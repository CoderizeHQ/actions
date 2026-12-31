import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { auditConfigProblems, GLOBAL_IGNORE_FILE, IGNORE_FILE, judgeAudit, readIgnores, runAudit } from './auditCheck.mjs'
import { combineOverrides, decisions, editWorkspace, existingPr, message, releaseAge, verify } from './lib/advisory.mjs'
import { runIfMain, summary } from './lib/report.mjs'

const exec = promisify(execFile)
const lock = 'pnpm-lock.yaml'
const workspace = 'pnpm-workspace.yaml'
const registry = new Map()
const gitAuth = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']

async function run(cmd, args, cwd) {
  const { stdout } = await exec(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

async function optional(file, fallback) {
  try { return await readFile(file, 'utf8') } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return fallback
  }
}

async function metadata(pkg) {
  if (!registry.has(pkg)) {
    const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(pkg))
    if (!response.ok) throw new Error(`Registry returned ${response.status} for ${pkg}`)
    registry.set(pkg, await response.json())
  }
  return registry.get(pkg)
}

class RateLimit extends Error {}

function guard(response) {
  const remaining = /^x-ratelimit-remaining:\s*(\d+)/im.exec(response)
  if (remaining && Number(remaining[1]) < 1000 || /(?:HTTP[^\n]*(?:403|429))[\s\S]*(?:rate limit|retry-after)|rate limit[^\n]*HTTP (?:403|429)/i.test(response)) {
    const reset = /^(?:x-ratelimit-reset|retry-after):[^\r\n]*/im.exec(response)
    throw new RateLimit('GitHub rate limit reached' + (reset ? ' — ' + reset[0] : ''))
  }
}

/** Read only headers and status for the default branch's lockfile. */
async function hasLock(repo) {
  try {
    guard(await run('gh', ['api', '-i', '--method', 'HEAD', `repos/CoderizeHQ/${repo}/contents/${lock}`]))
    return true
  } catch (err) {
    guard((err.stdout ?? '') + '\n' + (err.stderr ?? ''))
    if (/HTTP(?:\/\S+)? 404\b/.test(err.message + err.stdout)) return false
    throw err
  }
}

async function scan(result, dir, globals, runAt, write) {
  const repo = 'CoderizeHQ/' + result.repo
  const git = (...args) => run('git', args, dir)
  await git(...gitAuth, 'clone', '--depth', '1', 'https://github.com/' + repo + '.git', '.')
  const base = (await git('branch', '--show-current')).trim()
  const file = name => path.join(dir, name)
  const yaml = await optional(file(workspace), '')
  const pkg = JSON.parse(await readFile(file('package.json'), 'utf8'))
  const ignores = readIgnores(JSON.parse(await optional(file(IGNORE_FILE), '[]')), runAt.slice(0, 10))
  const problems = [...ignores.problems, ...auditConfigProblems(pkg, yaml)]
  if (problems.length) throw new Error(problems.join('\n'))
  const audit = await runAudit(dir)
  let prs
  for (const advisory of Object.values(audit.advisories ?? {})) {
    const judged = judgeAudit({ advisories: { advisory } }, ignores.ids, globals.via)
    if (!judged.failing.length && !judged.skipped.length) continue
    const a = { ghsa: advisory.github_advisory_id, package: advisory.module_name, severity: advisory.severity,
      vulnerable: advisory.vulnerable_versions, patched: advisory.patched_versions,
      locked: [...new Set(advisory.findings.map(f => f.version))] }
    if (judged.skipped.length) {
      result.advisories.push({ ...a, decision: 'ignored' })
      continue
    }
    prs ??= JSON.parse(await run('gh', ['pr', 'list', '--repo', repo, '--state', 'open',
      '--limit', '100000', '--json', 'title,body,url']))
    const pr = existingPr(prs, a.ghsa)
    if (pr) {
      result.advisories.push({ ...a, decision: 'pr-exists', pr })
      continue
    }
    const pack = await metadata(a.package)
    result.advisories.push(...decisions(a, pack, releaseAge(yaml), Date.parse(runAt)))
  }
  const targets = result.advisories.filter(a => a.decision === 'fixed')
  if (!targets.length) return
  try {
    combineOverrides(targets).forEach((row, i) => { targets[i].overrideLine = row.overrideLine })
    const before = await readFile(file(lock), 'utf8')
    await writeFile(file(workspace), editWorkspace(yaml, targets.map(a => a.overrideLine)))
    if (!/^pnpm@\d+\.\d+\.\d+(?:\+[^\s]+)?$/.test(pkg.packageManager)) throw new Error('Expected a pinned pnpm packageManager')
    const installed = (await run('pnpm', ['--version'], dir)).trim()
    if ('pnpm@' + installed !== pkg.packageManager.split('+')[0]) throw new Error('Project pnpm version unavailable')
    await run('pnpm', ['install', '--lockfile-only', '--ignore-scripts'], dir)
    const after = await runAudit(dir)
    const judged = judgeAudit(after, ignores.ids, globals.via)
    const remaining = targets.filter(a => judged.failing.some(line => line.includes(a.ghsa))).map(a => a.ghsa)
    const paths = (await git('diff', '--name-only', '-z', 'HEAD')).split('\0').filter(Boolean)
    const untracked = await git('ls-files', '--others', '--exclude-standard', '-z')
    const reason = verify(paths, untracked, remaining, before, await readFile(file(lock), 'utf8'))
    if (reason) throw new Error(reason)
  } catch (err) {
    for (const a of targets) Object.assign(a, { decision: 'not-auto-fixable', reason: err.message })
    return
  }
  if (!write) return
  const branch = 'fix/advisories-' + runAt.slice(0, 10).replaceAll('-', '') + '-' + randomUUID().slice(0, 8)
  const { title, body } = message(targets)
  await git('switch', '-c', branch)
  await git('add', '--', lock, workspace)
  await git('-c', 'user.name=coderizehq-bot', '-c', 'user.email=github-bot@coderize.dev', 'commit', '-m', title)
  await git(...gitAuth, 'push', 'origin', branch)
  const pr = (await run('gh', ['pr', 'create', '--repo', repo, '--base', base, '--head', branch, '--title', title, '--body', body], dir)).trim()
  for (const a of targets) a.pr = pr
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: 'string', multiple: true }, write: { type: 'boolean' }, json: { type: 'string' } } })
  const runAt = new Date().toISOString()
  const report = { runAt, repos: [], errors: [] }
  try {
    const globals = readIgnores(JSON.parse(await readFile(new URL('../' + GLOBAL_IGNORE_FILE, import.meta.url), 'utf8')), runAt.slice(0, 10), { global: true })
    if (globals.problems.length) throw new Error(globals.problems.join('\n'))
    const fleet = JSON.parse(await run('gh', ['repo', 'list', 'CoderizeHQ', '--no-archived', '--limit', '500', '--json', 'name'])).map(r => r.name)
    for (const repo of new Set(values.repo ?? fleet)) {
      const result = { repo, status: 'scanned', advisories: [] }
      report.repos.push(result)
      try {
        if (!fleet.includes(repo)) throw new Error('Repository missing from accessible active fleet')
        if (!await hasLock(repo)) result.status = 'no-lockfile'
        else {
          const dir = await mkdtemp(path.join(tmpdir(), 'advisory-'))
          try { await scan(result, dir, globals, runAt, values.write) }
          finally { await rm(dir, { recursive: true, force: true }) }
        }
      } catch (err) {
        result.status = 'error'
        report.errors.push({ repo, reason: err.message })
        if (err instanceof RateLimit) break
        guard(err.message)
      }
    }
  } catch (err) {
    report.errors.push({ reason: err.message })
    process.exitCode = 1
  }
  const output = [values.write ? 'Advisory sweep' : 'Advisory sweep (dry run)',
    ...report.repos.flatMap(r => [r.repo + ': ' + r.status, ...r.advisories.map(a => `  ${a.ghsa} ${a.package} ${a.locked.join(', ')}: ${a.decision} ${a.overrideLine ?? a.fixVersion ?? ''} ${a.reason ?? a.pr ?? ''}`)]),
    ...report.errors.map(e => `Error (${e.repo ?? 'fleet'}): ${e.reason}`)].join('\n')
  console.log(output)
  summary(output)
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n')
}

runIfMain(import.meta.url, main)
