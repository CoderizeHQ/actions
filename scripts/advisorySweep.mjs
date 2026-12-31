import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { auditConfigProblems, GLOBAL_IGNORE_FILE, IGNORE_FILE, judgeAudit, readIgnores, runAudit } from './auditCheck.mjs'
import { decide, editWorkspace, existingPr, overrides, pullRequest, releaseAge, verify } from './lib/advisory.mjs'
import { processCards } from './lib/advisoryCards.mjs'
import { findMergedOverridePRs, listOpenPRs, checkAuditStepFailed, updateBranch, categorizePRs } from './lib/advisoryBranches.mjs'
import { runIfMain, summary } from './lib/report.mjs'

const exec = promisify(execFile)
async function command(program, args, cwd) {
  const { stdout } = await exec(program, args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return stdout.trimEnd()
}
const gh = (...args) => command('gh', args)
const registry = new Map()

async function metadata(pkg) {
  if (!registry.has(pkg)) {
    const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(pkg), { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`Registry ${pkg}: HTTP ${response.status}`)
    registry.set(pkg, await response.json())
  }
  return registry.get(pkg)
}

async function optional(path, fallback) {
  try { return await readFile(path, 'utf8') } catch (err) {
    if (err.code === 'ENOENT') return fallback
    throw err
  }
}

async function audit(dir, ignores, globals) {
  const report = await runAudit(dir)
  return Object.values(report.advisories ?? {}).flatMap(item => {
    const { failing, skipped } = judgeAudit({ advisories: { item } }, ignores.ids, globals.via)
    if (!failing.length && !skipped.length) return []
    return [{
      ghsa: item.github_advisory_id, package: item.module_name, severity: item.severity,
      vulnerable: item.vulnerable_versions, patched: item.patched_versions,
      title: item.title, url: item.url, findings: item.findings,
      locked: [...new Set(item.findings.map(f => f.version))],
      decision: skipped.length ? 'ignored' : undefined,
    }]
  })
}

/** Check the default-branch contents endpoint and its real rate-limit headers. */
async function hasLock(repo) {
  let response
  let missing = false
  try {
    response = await gh('api', '-i', '--method', 'HEAD', `repos/${repo}/contents/pnpm-lock.yaml`)
  } catch (err) {
    if (!/HTTP 404/.test(err.stderr ?? '')) throw err
    missing = true
    response = err.stdout
  }
  const remaining = /^x-ratelimit-remaining:\s*(\d+)/im.exec(response)
  if (!remaining || Number(remaining[1]) < 1000) throw new Error('Rate limit budget unavailable or below 1000')
  return !missing
}

async function scan(result, dir, runAt, write) {
  const repo = 'CoderizeHQ/' + result.repo
  const git = (...args) => command('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args], dir)
  await git('clone', '--depth', '1', `https://github.com/${repo}.git`, '.')
  const base = await git('branch', '--show-current')
  const today = runAt.slice(0, 10)
  const workspace = join(dir, 'pnpm-workspace.yaml')
  const lock = join(dir, 'pnpm-lock.yaml')
  const yaml = await optional(workspace, '')
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  const ignores = readIgnores(JSON.parse(await optional(join(dir, IGNORE_FILE), '[]')), today)
  const globals = readIgnores(JSON.parse(await readFile(new URL('../' + GLOBAL_IGNORE_FILE, import.meta.url), 'utf8')), today, { global: true })
  const problems = [...ignores.problems, ...globals.problems, ...auditConfigProblems(pkg, yaml)]
  if (problems.length) throw new Error(problems.join('\n'))
  const findings = await audit(dir, ignores, globals)
  const prs = findings.some(f => !f.decision) ? JSON.parse(await gh('pr', 'list', '--repo', repo, '--state', 'open', '--limit', '10000', '--json', 'title,body,url')) : []
  for (const finding of findings) {
    const { findings: pathsByVersion, ...details } = finding
    const pr = existingPr(prs, finding.ghsa)
    if (finding.decision || pr) {
      result.advisories.push(finding.decision ? details : { ...details, decision: 'pr-exists', pr: pr.url })
      continue
    }
    const groups = new Map()
    for (const version of finding.locked) {
      const plan = decide(finding, version, await metadata(finding.package), releaseAge(yaml), Date.parse(runAt))
      const id = JSON.stringify(plan)
      if (!groups.has(id)) groups.set(id, { ...details, ...plan, locked: [] })
      const group = groups.get(id)
      group.locked.push(version)
      if (plan.decision === 'flag') {
        group.paths ??= []
        for (const hit of pathsByVersion.filter(hit => hit.version === version)) {
          group.paths.push(...(hit.paths?.length ? hit.paths : ['']))
        }
      }
    }
    result.advisories.push(...groups.values())
  }
  const rows = result.advisories.filter(row => row.decision === 'fixed')
  if (!rows.length) return
  try {
    const entries = overrides(rows)
    for (const row of rows) row.overrideLine = entries.find(entry => entry.key === row.key).line
    const before = await readFile(lock, 'utf8')
    await writeFile(workspace, editWorkspace(yaml, entries))
    const pin = /^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/.exec(pkg.packageManager)
    if (!pin || await command('pnpm', ['--version'], dir) !== pin[1]) throw new Error('Project pnpm version unavailable')
    await command('pnpm', ['install', '--lockfile-only', '--ignore-scripts'], dir)
    const remaining = (await audit(dir, ignores, globals)).filter(a => !a.decision && rows.some(row => row.ghsa === a.ghsa))
    const reason = verify((await git('diff', 'HEAD', '--name-only')).split('\n'), await git('ls-files', '--others', '--exclude-standard'),
      remaining.map(a => a.ghsa), before, await readFile(lock, 'utf8'))
    if (reason) throw new Error(reason)
  } catch (err) {
    for (const row of rows) Object.assign(row, { decision: 'not-auto-fixable', reason: err.message })
    return
  } finally {
    for (const row of rows) delete row.key
  }
  if (!write) return
  const branch = `fix/advisories-${today.replaceAll('-', '')}-${randomUUID().slice(0, 8)}`
  const { title, body } = pullRequest(rows)
  await git('switch', '-c', branch)
  await git('add', '--', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')
  await git('-c', 'user.name=coderizehq-bot', '-c', 'user.email=github-bot@coderize.dev', 'commit', '-m', title)
  await git('push', 'origin', branch)
  const pr = await gh('pr', 'create', '--repo', repo, '--base', base, '--head', branch, '--title', title, '--body', body)
  for (const row of rows) row.pr = pr
}

async function updateBranches(values, report, fleetNames) {
  // Determine repos to process
  const repos = values.repo ?? [...fleetNames]
  
  const repoToken = await gh('auth', 'token')
  const today = new Date().toISOString().slice(0, 10)
  const since = today.replace(/-(\d{2})-(\d{2})$/, (m, mm, dd) => `-${mm}-${String(Number(dd) - 7).padStart(2, '0')}`) // 7 days ago
  
  const mergedOverridePRs = new Map() // repo -> array of PRs
  
  for (const repoName of repos) {
    const repo = `CoderizeHQ/${repoName}`
    if (!fleetNames.has(repoName)) {
      report.errors.push({ repo: repoName, reason: 'Repo missing from accessible non-archived fleet' })
      continue
    }
    
    try {
      const prs = await findMergedOverridePRs(repoToken, repo, since)
      mergedOverridePRs.set(repo, prs)
    } catch (err) {
      report.errors.push({ repo: repoName, reason: `Failed to fetch merged PRs: ${err.message}` })
    }
  }
  
  // Collect all GHSA IDs from merged override PRs
  const allGHSAIds = new Set()
  for (const prs of mergedOverridePRs.values()) {
    for (const pr of prs) {
      pr.ghsaIds?.forEach(id => allGHSAIds.add(id))
    }
  }
  
  const results = {
    updated: [],
    skipped: [],
    failed: [],
  }
  
  // For each repo, find open PRs that need branch updates
  for (const repoName of repos) {
    const repo = `CoderizeHQ/${repoName}`
    const repoMergedPRs = mergedOverridePRs.get(repo) || []
    
    // Skip if no merged override PRs
    if (!repoMergedPRs.length) continue
    
    try {
      const openPRs = await listOpenPRs(repoToken, repo)
      
      for (const mergedPR of repoMergedPRs) {
        if (!mergedPR.ghsaIds?.length) continue
        
        for (const openPR of openPRs) {
          // Skip drafts, forks, renovate branches
          if (openPR.draft) continue
          if (openPR.head.repo?.full_name !== repo) continue
          if (openPR.headRef?.startsWith('renovate/')) continue
          
          // Check if this PR's commits failed the Dependency audit for our GHSA IDs
          const auditFailed = await checkAuditStepFailed(repoToken, repo, openPR, mergedPR.ghsaIds)
          
          if (auditFailed) {
            // Update the branch
            const result = { repo: repoName, pr: openPR.number, title: openPR.title }
            
            if (values.write) {
              try {
                await updateBranch(repo, openPR.number)
                results.updated.push({ ...result, branch: openPR.headRef, mergedPR: mergedPR.number })
              } catch (err) {
                if (err.message === 'conflict') {
                  results.failed.push({ ...result, branch: openPR.headRef, reason: 'conflict' })
                } else {
                  results.failed.push({ ...result, branch: openPR.headRef, reason: err.message })
                }
              }
            } else {
              // Dry run - just record as would-be-updated
              results.updated.push({ ...result, branch: openPR.headRef, mergedPR: mergedPR.number, dryRun: true })
            }
          } else {
            results.skipped.push({ 
              repo: repoName, 
              pr: openPR.number, 
              branch: openPR.headRef,
              reason: 'audit passed or not found',
            })
          }
        }
      }
    } catch (err) {
      report.errors.push({ repo: repoName, reason: `Failed to process: ${err.message}` })
    }
  }
  
  // Output results
  for (const item of results.updated) {
    console.log(`updated: PR #${item.pr} (${item.repo})${item.dryRun ? ' [dry-run]' : ''}`)
  }
  for (const item of results.skipped) {
    console.log(`skipped: PR #${item.pr} (${item.repo}) - ${item.reason}`)
  }
  for (const item of results.failed) {
    console.log(`failed: PR #${item.pr} (${item.repo}) - ${item.reason}`)
  }
  
  const message = `Update branches: ${results.updated.length} updated, ${results.skipped.length} skipped, ${results.failed.length} failed`
  console.log(message)
  summary(message)
  if (values.json) await writeFile(values.json, JSON.stringify({ ...report, results }, null, 2) + '\n')
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: 'string', multiple: true }, write: { type: 'boolean' }, cards: { type: 'boolean' }, json: { type: 'string' }, 'update-branches': { type: 'boolean' } } })
  const report = { runAt: new Date().toISOString(), repos: [], errors: [] }
  let fleet = []
  let stopped
  try {
    fleet = JSON.parse(await gh('repo', 'list', 'CoderizeHQ', '--no-archived', '--limit', '500', '--json', 'name'))
  } catch (err) {
    stopped = err.message
    report.errors.push({ repo: 'CoderizeHQ', reason: stopped })
    process.exitCode = 1
  }
  const names = new Set(fleet.map(r => r.name))
  if (values['update-branches']) {
    await updateBranches(values, report, names)
    return
  }
  for (const repo of new Set(values.repo ?? names)) {
    const result = { repo, status: 'scanned', advisories: [] }
    report.repos.push(result)
    try {
      if (stopped) throw new Error(stopped)
      if (!names.has(repo)) throw new Error('Repo missing from accessible non-archived fleet')
      if (await hasLock('CoderizeHQ/' + repo)) {
        const dir = await mkdtemp(join(tmpdir(), 'advisory-'))
        try { await scan(result, dir, report.runAt, values.write) } finally { await rm(dir, { recursive: true, force: true }) }
      } else result.status = 'skipped-no-lockfile'
    } catch (err) {
      result.status = 'error'
      report.errors.push({ repo, reason: err.message })
      if (/rate limit|rate-limit/i.test(err.message)) stopped = 'Scan stopped at GitHub rate limit'
    }
    console.log(repo, result.status)
    for (const row of result.advisories) console.log(' ', row.ghsa, row.package, row.locked.join(', '), row.decision, row.reason ?? row.overrideLine ?? row.fixVersion ?? '')
  }
  try {
    await processCards(report, values)
  } catch (err) {
    report.errors.push({ repo: 'Build ledger', reason: err.message })
    process.exitCode = 1
  }
  for (const error of report.errors) console.log('Error:', error.repo, error.reason)
  const message = `${values.write ? 'Write' : 'Dry'} run: ${report.repos.length} repositories, ${report.errors.length} errors`
  console.log(message)
  summary(message)
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n')
}

runIfMain(import.meta.url, main)
