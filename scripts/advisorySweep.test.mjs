import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/** Exercise discovery, failure isolation and reporting without GitHub credentials. */
test('fleet dry run reports a failed fetch separately from a missing lockfile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"bad"},{"name":"empty"},{"name":"stdout404"}]' ;;
  "api "*bad/contents/pnpm-lock.yaml) echo 'gh: server error (HTTP 502)' >&2; exit 1 ;;
  "api "*empty/contents/pnpm-lock.yaml) echo 'X-RateLimit-Remaining: 4000'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  "api "*stdout404/contents/pnpm-lock.yaml) echo 'HTTP/2.0 404 Not Found'; echo 'X-Ratelimit-Remaining: 4000'; echo 'unexpected end of JSON input' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(report.repos.map(r => r.status), ['error', 'skipped-no-lockfile', 'skipped-no-lockfile'])
  assert.deepEqual(report.errors.map(e => e.repo), ['bad'])
})

test('hasLock treats a gh HEAD failure whose stdout status line is 404 as missing lockfile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"test"}]' ;;
  "api -i --method HEAD repos/CoderizeHQ/test/contents/pnpm-lock.yaml") echo 'HTTP/2.0 404 Not Found'; echo 'X-Ratelimit-Remaining: 4000'; echo 'unexpected end of JSON input' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path, '--repo', 'test'], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.strictEqual(report.repos[0].status, 'skipped-no-lockfile')
})

test('hasLock errors on 500 status line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"test"}]' ;;
  "api -i --method HEAD repos/CoderizeHQ/test/contents/pnpm-lock.yaml") echo 'HTTP/2.0 500 Internal Server Error'; echo 'X-Ratelimit-Remaining: 4000'; echo 'server error' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path, '--repo', 'test'], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.strictEqual(report.repos[0].status, 'error')
})

/** A fake gh for the update-branches pass: one override PR merged in `site`, one open PR whose audit failed on it. */
async function fakeGh(dir) {
  const ghsa = 'GHSA-p9q2-3w37-w9wr'
  const answers = {
    search: { data: { rateLimit: { remaining: 4000 }, search: { pageInfo: { hasNextPage: false }, nodes: [
      { number: 7, url: 'https://github.com/CoderizeHQ/site/pull/7', mergedAt: '2026-12-30T10:00:00Z', repository: { name: 'site' },
        author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-20261230-ab12cd34', title: 'fix(deps): override minimatch', body: `- ${ghsa} (high)` },
    ] } } },
    open: { data: { rateLimit: { remaining: 4000 }, repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [
      { number: 12, url: 'https://github.com/CoderizeHQ/site/pull/12', isDraft: false, isCrossRepository: false,
        headRefName: 'feature/events', headRefOid: 'abc123', baseRefName: 'main' },
      { number: 13, url: 'https://github.com/CoderizeHQ/site/pull/13', isDraft: false, isCrossRepository: false,
        headRefName: 'renovate/astro-6.x', headRefOid: 'def456', baseRefName: 'main' },
    ] } } } },
    runs: { workflow_runs: [{ id: 50, workflow_id: 1, status: 'completed', conclusion: 'failure', event: 'pull_request', head_sha: 'abc123',
      head_branch: 'feature/events', pull_requests: [{ number: 12 }], created_at: '2026-12-30T14:00:00Z',
      referenced_workflows: [{ path: 'CoderizeHQ/actions/.github/workflows/ci-node.yml@v1' }] }] },
    jobs: { jobs: [{ id: 60, steps: [{ name: 'Dependency audit', conclusion: 'failure', started_at: '2026-12-30T14:00:10Z', completed_at: '2026-12-30T14:00:20Z' }] }] },
    log: [
      '2026-12-30T14:00:10.5000000Z ##[group]Run node "actions/scripts/auditCheck.mjs"',
      `2026-12-30T14:00:15.0000000Z ##[error]minimatch 3.0.4: ${ghsa} [high] ReDoS`,
      '2026-12-30T14:00:15.1000000Z ##[error]Process completed with exit code 1.',
      '2026-12-30T14:00:20.0000000Z Post job cleanup.',
    ].join('\n') + '\n',
    compare: { behind_by: 3 },
  }
  const script = `#!${process.execPath}
const { appendFileSync } = process.getBuiltinModule('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(dir, 'calls.log'))}, JSON.stringify(args) + '\\n')
const answers = ${JSON.stringify(answers)}
const line = args.join(' ')
const rest = body => process.stdout.write('HTTP/2.0 200 OK\\nX-Ratelimit-Remaining: 4000\\n\\n' + JSON.stringify(body))
if (line.startsWith('repo list')) process.stdout.write(JSON.stringify([{ name: 'site' }, { name: 'other' }]))
else if (args[1] === 'graphql') process.stdout.write(JSON.stringify(args.some(a => a.startsWith('q=')) ? answers.search : answers.open))
else if (line.includes('/actions/runs?head_sha=')) rest(answers.runs)
else if (line.includes('/actions/runs/50/jobs')) rest(answers.jobs)
else if (line.includes('/actions/jobs/60/logs')) process.stdout.write(answers.log)
else if (line.includes('/compare/main...abc123')) rest(answers.compare)
else if (line.includes('/pulls/12/update-branch')) process.stdout.write('HTTP/2.0 202 Accepted\\nX-Ratelimit-Remaining: 4000\\n\\n{"message":"Updating pull request branch."}')
else { process.stderr.write('gh: unexpected ' + line + ' (HTTP 404)'); process.exit(1) }
`
  await writeFile(join(dir, 'gh'), script, { mode: 0o755 })
  return { env: { ...process.env, PATH: dir + ':' + process.env.PATH, GITHUB_STEP_SUMMARY: '' }, calls: async () => (await readFile(join(dir, 'calls.log'), 'utf8')).trim().split('\n').map(l => JSON.parse(l)) }
}

test('--update-branches dry run lists the PR it would update, writes nothing, and keeps the state record', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-branches-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, calls } = await fakeGh(dir)
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const state = join(dir, 'state.json')
  const record = { updatePasses: { site: '2026-12-29T06:00:00.000Z', other: '2026-12-30T06:00:00.000Z' } }
  await writeFile(state, JSON.stringify(record))
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '--update-branches', '--state', state, '--json', join(dir, 'report.json')], { env })
  assert.match(stdout, /^would-update CoderizeHQ\/site#12 GHSA-p9q2-3w37-w9wr$/m)
  assert.match(stdout, /^skipped \(renovate branch\) CoderizeHQ\/site#13$/m)
  assert.match(stdout, /Dry run, update branches since 2026-12-29T06:00:00.000Z: 1 override PRs, 1 would-update, 1 skipped, 0 errors/)
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
  assert.deepEqual(report.updateBranches.prs.map(row => [row.number, row.status]), [[12, 'would-update'], [13, 'skipped']])
  assert.deepEqual(report.repos, [], 'the advisory scan does not run')
  const made = await calls()
  assert.ok(made.some(args => args.includes('q=org:CoderizeHQ is:pr is:merged merged:>=2026-12-29T06:00:00+00:00')))
  assert.ok(!made.some(args => args.join(' ').includes('update-branch')))
  assert.ok(!made.some(args => /\bmerge\b/.test(args.join(' ')) && !args.join(' ').includes('is:merged')), 'no merge call')
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')), record, 'a dry run records nothing')
})

test('--update-branches --write --repo updates the picked PR only and records the pass for that repo alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-branches-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, calls } = await fakeGh(dir)
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const state = join(dir, 'state.json')
  await writeFile(state, JSON.stringify({ updatePasses: { other: '2026-12-20T06:00:00.000Z' } }))
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '--update-branches', '--write', '--repo', 'site', '--state', state], { env })
  assert.match(stdout, /^updated CoderizeHQ\/site#12 /m)
  const updates = (await calls()).filter(args => args.join(' ').includes('update-branch'))
  assert.deepEqual(updates, [['api', '-i', '--method', 'PUT', 'repos/CoderizeHQ/site/pulls/12/update-branch', '-f', 'expected_head_sha=abc123']])
  const { updatePasses } = JSON.parse(await readFile(state, 'utf8'))
  assert.ok(Date.now() - Date.parse(updatePasses.site) < 60000)
  assert.equal(updatePasses.other, '2026-12-20T06:00:00.000Z', 'the repo the pass never looked at keeps its record')
})
