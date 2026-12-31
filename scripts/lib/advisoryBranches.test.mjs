import assert from 'node:assert/strict'
import test from 'node:test'
import {
  failingIds, ghApi, ghsaIds, isCiRun, judgePr, latestRun, mergedOverrides, overrideFix, RateLimitError, sinceFor, stepLog, updateBranchesPass,
} from './advisoryBranches.mjs'

const FIXED = 'GHSA-p9q2-3w37-w9wr'
const OTHER = 'GHSA-23c5-xmqv-rm74'
const AUDIT = { name: 'Dependency audit', conclusion: 'failure', started_at: '2026-12-30T14:00:10Z', completed_at: '2026-12-30T14:00:20Z' }

/**
 * A job log in the runner's format (as GitHub serves it, BOM included): every line stamped, the step before the
 * audit still writing in the audit's first second, the audit's lines, then the next step.
 */
function log(...auditLines) {
  return '\uFEFF' + [
    '2026-12-30T14:00:01.1000000Z ##[group]Run node "actions/scripts/lockfileCheck.mjs"',
    `2026-12-30T14:00:10.2000000Z ##[error]lockfile names ${OTHER} in the step before the audit`,
    '2026-12-30T14:00:10.4000000Z ##[group]Run node "actions/scripts/auditCheck.mjs"',
    '2026-12-30T14:00:10.4100000Z ##[endgroup]',
    ...auditLines.map(line => `2026-12-30T14:00:15.5000000Z ${line}`),
    '2026-12-30T14:00:19.9000000Z ##[error]Process completed with exit code 1.',
    '2026-12-30T14:00:20.3000000Z ##[group]Run actionlint',
    `2026-12-30T14:00:20.4000000Z ##[error]actionlint names ${OTHER} after the audit`,
    '2026-12-30T14:00:21.0000000Z Post job cleanup.',
    '',
  ].join('\n')
}

function pr(number, extra = {}) {
  return {
    number, url: `https://github.com/CoderizeHQ/site/pull/${number}`, isDraft: false, isCrossRepository: false,
    headRefName: `feature/${number}`, headRefOid: `sha${number}`, baseRefName: 'main', ...extra,
  }
}

/**
 * A stubbed GitHub. `heads` maps a head sha to its runs, each `{ conclusion, jobs: [{ steps, log }] }`: by default a
 * pull_request run of a ci-node workflow, of the PR `pr(n)` makes for that sha, newer the later it is listed (any run
 * field overrides). And
 * `behind` maps a head sha to its compare's behind_by (1 when left out). Records every call.
 */
function github({ merged = [], open = {}, heads = {}, behind = {}, updateFails = new Set() } = {}) {
  const calls = []
  const jobs = new Map()
  const runs = new Map()
  let id = 0
  for (const [sha, list] of Object.entries(heads)) {
    runs.set(sha, list.map((run, i) => {
      const runId = ++id
      jobs.set(runId, (run.jobs ?? []).map(job => ({ ...job, id: ++id })))
      const n = Number(sha.replace(/^sha/, ''))
      return {
        id: runId, workflow_id: run.workflow ?? 1 + i, status: run.status ?? 'completed', conclusion: run.conclusion,
        event: 'pull_request', head_sha: sha, head_branch: `feature/${n}`, pull_requests: [{ number: n }],
        created_at: new Date(Date.UTC(2026, 11, 30, 14, i)).toISOString(),
        referenced_workflows: [{ path: 'CoderizeHQ/actions/.github/workflows/ci-node.yml@v1', sha: 'abc', ref: 'refs/tags/v1' }],
        ...run.fields,
      }
    }))
  }
  const logs = new Map([...jobs.values()].flat().map(job => [job.id, job.log ?? '']))
  return {
    calls,
    async graphql(query, variables) {
      calls.push(['graphql', variables])
      if (variables.q) return { search: { pageInfo: { hasNextPage: false }, nodes: merged } }
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: open[variables.name] ?? [] } } }
    },
    async rest(path, opts = {}) {
      calls.push([opts.method ?? 'GET', path, opts.fields])
      let m
      if ((m = /actions\/runs\?head_sha=([^&]+)/.exec(path))) return { workflow_runs: [...(runs.get(m[1]) ?? [])].reverse() }
      if ((m = /actions\/runs\/(\d+)\/jobs/.exec(path))) return { jobs: jobs.get(Number(m[1])) }
      if ((m = /compare\/main\.\.\.(\w+)/.exec(path))) return { behind_by: behind[m[1]] ?? 1 }
      if ((m = /pulls\/(\d+)\/update-branch$/.exec(path))) {
        if (updateFails.has(Number(m[1]))) throw new Error('merge conflict between base and head (HTTP 422)')
        return { message: 'Updating pull request branch.' }
      }
      throw new Error('unexpected ' + path)
    },
    async log(path) {
      calls.push(['log', path])
      return logs.get(Number(/jobs\/(\d+)\/logs/.exec(path)[1]))
    },
  }
}

const failedAudit = (...lines) => [{ conclusion: 'failure', jobs: [{ steps: [{ name: 'Checkout', conclusion: 'success' }, AUDIT], log: log(...lines) }] }]
const fixed = new Set([FIXED])
/** What auditCheck.mjs's failing line looks like in the job log. */
const error = id => `##[error]minimatch 3.0.4: ${id} [high] ReDoS (fixed in >=3.1.3)`

test('ghsaIds finds each id once, in canonical case', () => {
  assert.deepEqual(ghsaIds(`fix ${FIXED} and ghsa-P9Q2-3W37-W9WR, ${OTHER}`), [FIXED, OTHER])
  assert.deepEqual(ghsaIds('GHSA-aaaa-bbbb-cccc is not a valid id'), [])
  assert.deepEqual(ghsaIds(undefined), [])
})

test('each repo looks back to its own last recorded pass, else 7 days, across a month boundary', () => {
  const state = { updatePasses: { site: '2026-12-30T06:00:00.000Z', bad: 'garbage' } }
  assert.equal(sinceFor(state, 'site', '2026-12-31T06:00:00.000Z'), '2026-12-30T06:00:00.000Z')
  assert.equal(sinceFor(state, 'other', '2027-01-03T06:00:00.000Z'), '2026-12-27T06:00:00.000Z')
  assert.equal(sinceFor(state, 'bad', '2026-03-02T00:00:00.000Z'), '2026-02-23T00:00:00.000Z')
  assert.equal(sinceFor(undefined, 'site', '2026-03-02T00:00:00.000Z'), '2026-02-23T00:00:00.000Z')
})

test('override PRs: the bot from fix/advisories-, or a GHSA title that changed only the two pnpm files', () => {
  const bot = { author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-20261230-ab12cd34', title: 'fix(deps): override', body: `- ${FIXED} (moderate)` }
  assert.deepEqual(overrideFix(bot), [FIXED])
  assert.deepEqual(overrideFix({ ...bot, author: { login: 'coderizehq-bot[bot]' } }), [FIXED])
  assert.equal(overrideFix({ ...bot, author: { login: 'someone' } }), null, 'another author on that branch, with no GHSA title')
  const files = (...paths) => ({ totalCount: paths.length, nodes: paths.map(path => ({ path })) })
  const hand = { author: { login: 'GilbertJames' }, headRefName: 'fix/minimatch', title: `fix(deps): override minimatch for ${FIXED}`, body: '' }
  assert.deepEqual(overrideFix({ ...hand, files: files('pnpm-workspace.yaml', 'pnpm-lock.yaml') }), [FIXED])
  assert.deepEqual(overrideFix({ ...hand, files: files('pnpm-lock.yaml') }), [FIXED])
  assert.equal(overrideFix({ ...hand, files: files('pnpm-lock.yaml', 'package.json') }), null)
  assert.equal(overrideFix({ ...hand, files: { totalCount: 4, nodes: files('pnpm-lock.yaml', 'pnpm-workspace.yaml').nodes } }), null)
  assert.equal(overrideFix({ ...hand, title: 'chore: lockfile', body: FIXED, files: files('pnpm-lock.yaml') }), null, 'GHSA only in the body')
  const leftOpen = { ...hand, body: `Fixes the title's advisory. ${OTHER} is still open: no fix upstream yet.`, files: files('pnpm-lock.yaml') }
  assert.deepEqual(overrideFix(leftOpen), [FIXED], 'a hand-made PR fixed only the ids its title names')
})

test('the bot\'s override PR fixed only the ids its body lists as fixed', () => {
  const bot = { author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-20261230-ab12cd34', title: 'fix(deps): override 2 packages' }
  const body = `- ${FIXED} (high): minimatch 3.0.4 → 3.1.3\n  \`minimatch@<3.1.3: ^3.1.3\`\n\nNot fixed here: ${OTHER} (no fix in range).`
  assert.deepEqual(overrideFix({ ...bot, body }), [FIXED])
  assert.equal(overrideFix({ ...bot, body: `Mentions ${FIXED} but lists nothing as fixed` }), null)
})

test('mergedOverrides searches the org once from the since time and keeps the override PRs', async () => {
  const api = github({ merged: [
    { number: 7, url: 'u7', mergedAt: 'm', repository: { name: 'site' }, author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-x', title: 't', body: `- ${FIXED} (high): x` },
    { number: 8, url: 'u8', mergedAt: 'm', repository: { name: 'site' }, author: { login: 'renovate' }, headRefName: 'renovate/x', title: 'chore(deps): update', body: '', files: { totalCount: 1, nodes: [{ path: 'package.json' }] } },
    {},
  ] })
  assert.deepEqual(await mergedOverrides(api, '2026-12-24T06:00:00.000Z'), [{ repo: 'site', number: 7, url: 'u7', mergedAt: 'm', ghsa: [FIXED] }])
  assert.deepEqual(api.calls, [['graphql', { q: 'org:CoderizeHQ is:pr is:merged merged:>=2026-12-24T06:00:00+00:00', after: undefined }]])
})

test('picked when the latest run failed its audit step on a fixed GHSA', async () => {
  const api = github({ heads: { sha1: failedAudit(error(FIXED)) } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
  // auditCheck.mjs's own ::error:: form, should a log carry it unconverted.
  const raw = github({ heads: { sha1: failedAudit(`::error::minimatch 3.0.4: ${FIXED} [high] ReDoS`) } })
  assert.deepEqual(await judgePr(raw, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
})

test('skipped when the audit step names only other advisories', async () => {
  const api = github({ heads: { sha1: failedAudit(`##[error]tar 6.0.0: ${OTHER} [high] Path traversal`) } })
  const verdict = await judgePr(api, 'site', pr(1), fixed)
  assert.deepEqual(verdict, { pick: false, reason: `audit failed only on other advisories: ${OTHER}` })
})

test('a fixed id in the audit\'s notices does not count: only its failing lines do', async () => {
  const api = github({ heads: { sha1: failedAudit(
    `##[notice]ignored: minimatch 3.0.4: ${FIXED} [high] ReDoS (fixed in >=3.1.3)`,
    `::notice::audit-ignore.json ignores ${FIXED}, which no longer applies; remove it`,
    `##[error]tar 6.0.0: ${OTHER} [high] Path traversal`,
  ) } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: `audit failed only on other advisories: ${OTHER}` })
  assert.deepEqual(failingIds([`##[notice]x ${error(FIXED)}`, `::error file=a.js::tar 6.0.0: ${OTHER} [high] x`, `echo "${error(FIXED)}"`]), [OTHER])
})

test('a fixed id in another audit error (an expired or malformed ignore) does not count', async () => {
  const expired = `##[error]audit-ignore.json[0]: the ignore for ${FIXED} expired on 2026-12-01; fix the dependency or renew the ignore with a new reason`
  const api = github({ heads: { sha1: failedAudit(expired, `##[error]tar 6.0.0: ${OTHER} [high] Path traversal (fixed in >=6.2.1)`) } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: `audit failed only on other advisories: ${OTHER}` })
  assert.deepEqual(failingIds([
    expired,
    `##[error]audit-ignore.json[1]: ${FIXED} needs a reason (why it's safe to ship, in a sentence)`,
    `##[error]audit-ignore-global.json[0]: ${FIXED} needs via, the package every path to the advisory must run through (e.g. svgo)`,
  ]), [])
  // The global-ignore failure is still an advisory failure: auditCheck appends why the fleet-wide ignore missed it.
  assert.deepEqual(failingIds([`##[error]minimatch 3.0.4: ${FIXED} [moderate] ReDoS (fixed in >=3.1.3); audit-ignore-global.json covers it only via svgo, and a path here avoids it`]), [FIXED])
  // Below moderate auditCheck never fails, so a [low] line is no failing advisory.
  assert.deepEqual(failingIds([`##[error]x 1.0.0: ${FIXED} [low] y`]), [])
})

test('an id elsewhere in the job log does not count: only the audit step\'s lines are read', async () => {
  // The log's steps either side of the audit fail on OTHER, inside the audit step's first and last second.
  const api = github({ heads: { sha1: failedAudit(error(FIXED)) } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), new Set([OTHER])), { pick: false, reason: `audit failed only on other advisories: ${FIXED}` })
  const noId = github({ heads: { sha1: failedAudit('##[error]package.json sets pnpm.auditConfig') } })
  assert.equal((await judgePr(noId, 'site', pr(1), new Set([OTHER]))).reason, 'audit failed on no advisory')
})

test('skipped when the audit step\'s lines cannot be told apart in the job log', async () => {
  const untimed = [{ conclusion: 'failure', jobs: [{ steps: [AUDIT], log: log(error(FIXED)).replace('2026-12-30T14:00:15.5000000Z ', '') }] }]
  const api = github({ heads: { sha1: untimed } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'could not find the Dependency audit step\'s own lines in the job log' })
})

test('skipped when another step failed and the audit did not', async () => {
  const lint = [{ conclusion: 'failure', jobs: [{ steps: [{ name: 'Lint', conclusion: 'failure' }, { ...AUDIT, conclusion: 'skipped' }] }] }]
  const api = github({ heads: { sha1: lint } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'failed outside the Dependency audit step' })
  assert.ok(!api.calls.some(([kind]) => kind === 'log'), 'no log read when the audit step did not fail')
})

test('only this PR\'s own CI runs count, not other runs on the same commit', async () => {
  const push = { ...failedAudit(error(FIXED))[0], workflow: 7, fields: { event: 'push' } }
  const otherPr = { ...failedAudit(error(FIXED))[0], workflow: 8, fields: { pull_requests: [{ number: 99 }] } }
  const otherBranch = { ...failedAudit(error(FIXED))[0], workflow: 9, fields: { head_branch: 'feature/elsewhere', pull_requests: [] } }
  const green = { workflow: 5, conclusion: 'success' }
  const api = github({ heads: { sha1: [push, otherPr, otherBranch, green] } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'latest CI run did not fail' })
  assert.ok(!api.calls.some(([, path]) => /\/jobs/.test(path ?? '')), 'no other run\'s jobs read')
  const onlyOthers = github({ heads: { sha1: [push, otherPr] } })
  assert.equal((await judgePr(onlyOthers, 'site', pr(1), fixed)).reason, 'no CI run for this PR on its head')
  // A PR run with no pull_requests listed still counts when its branch and head match.
  const unlisted = github({ heads: { sha1: [{ ...failedAudit(error(FIXED))[0], fields: { pull_requests: [] } }] } })
  assert.equal((await judgePr(unlisted, 'site', pr(1), fixed)).pick, true)
})

test('only the newest CI run counts, across competing CI workflows for the same PR and head', async () => {
  // Two pull_request workflows that both call ci-node: an older one failed its audit, a newer one passed.
  const older = { ...failedAudit(error(FIXED))[0], workflow: 5 }
  const newer = { workflow: 6, conclusion: 'success' }
  const api = github({ heads: { sha1: [older, newer] } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'latest CI run did not fail' })
  assert.ok(!api.calls.some(([, path]) => /\/jobs/.test(path ?? '')), 'the older run\'s jobs are never read')
  // The other way round: the newer CI workflow's failed audit is the one judged.
  const flipped = github({ heads: { sha1: [{ workflow: 6, conclusion: 'success' }, { ...failedAudit(error(FIXED))[0], workflow: 5 }] } })
  assert.deepEqual(await judgePr(flipped, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
  // A re-run of the older workflow's run started after the newer one: that attempt is the latest.
  const rerun = { ...older, fields: { run_started_at: '2026-12-30T15:00:00Z' } }
  const rerunApi = github({ heads: { sha1: [rerun, newer] } })
  assert.deepEqual(await judgePr(rerunApi, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
  // A newer CI run still going skips the PR, even with an older failed audit.
  const going = github({ heads: { sha1: [older, { workflow: 6, status: 'in_progress', conclusion: null }] } })
  assert.deepEqual(await judgePr(going, 'site', pr(1), fixed), { pick: false, reason: 'CI still running' })
})

test('runs of workflows that call neither ci-node nor ci-site do not count', async () => {
  const image = { fields: { referenced_workflows: [{ path: 'CoderizeHQ/actions/.github/workflows/build-app-image.yml@v1' }] } }
  // A newer image build, still running or failed, beside the older failed audit: the audit run is the latest CI run.
  const api = github({ heads: { sha1: [{ ...failedAudit(error(FIXED))[0], workflow: 5 }, { ...image, workflow: 6, status: 'in_progress', conclusion: null }] } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
  const onlyImage = github({ heads: { sha1: [{ ...failedAudit(error(FIXED))[0], ...image }] } })
  assert.equal((await judgePr(onlyImage, 'site', pr(1), fixed)).reason, 'no CI run for this PR on its head')
  const local = github({ heads: { sha1: [{ ...failedAudit(error(FIXED))[0], fields: { referenced_workflows: [] } }] } })
  assert.equal((await judgePr(local, 'site', pr(1), fixed)).reason, 'no CI run for this PR on its head')
  assert.equal(isCiRun({ referenced_workflows: [{ path: 'CoderizeHQ/actions/.github/workflows/ci-site.yml@v1' }] }), true)
  assert.equal(isCiRun({ referenced_workflows: [{ path: 'someone/actions/.github/workflows/ci-node.yml@v1' }] }), false)
  assert.equal(isCiRun({}), false)
})

test('latestRun picks the newest run whatever order the API lists them in', () => {
  const runs = [
    { id: 3, created_at: '2026-12-30T14:00:00Z' },
    { id: 9, created_at: '2026-12-30T15:00:00Z' },
    { id: 4, created_at: '2026-12-30T15:00:00Z' },
    { id: 2, created_at: '2026-12-30T13:00:00Z', run_started_at: '2026-12-30T16:00:00Z' },
  ]
  assert.equal(latestRun(runs).id, 2, 'a re-run that started last')
  assert.equal(latestRun([...runs].reverse()).id, 2)
  assert.equal(latestRun(runs.slice(0, 3)).id, 9, 'same time: the higher id')
  assert.equal(latestRun(runs.slice(0, 3).reverse()).id, 9)
  assert.equal(latestRun([]), undefined)
})

test('only the latest run on the head counts', async () => {
  // An older failed audit run of the same workflow, then a green rerun.
  const api = github({ heads: { sha1: [...failedAudit(error(FIXED)).map(run => ({ ...run, workflow: 5 })), { workflow: 5, conclusion: 'success' }] } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'latest CI run did not fail' })
  const running = github({ heads: { sha1: [{ status: 'in_progress', conclusion: null }] } })
  assert.equal((await judgePr(running, 'site', pr(1), fixed)).reason, 'CI still running')
  assert.equal((await judgePr(github(), 'site', pr(1), fixed)).reason, 'no CI run for this PR on its head')
})

test('drafts, forks and renovate/ branches are skipped without a call', async () => {
  const api = github()
  assert.equal((await judgePr(api, 'site', pr(1, { isDraft: true }), fixed)).reason, 'draft')
  assert.equal((await judgePr(api, 'site', pr(2, { isCrossRepository: true }), fixed)).reason, 'fork')
  assert.equal((await judgePr(api, 'site', pr(3, { headRefName: 'renovate/minimatch-10.x' }), fixed)).reason, 'renovate branch')
  assert.deepEqual(api.calls, [])
})

test('skipped when the head is behind nothing', async () => {
  const api = github({ heads: { sha1: failedAudit(error(FIXED)) }, behind: { sha1: 0 } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'already up to date with main' })
})

test('stepLog keeps only the audit step\'s own section, and gives up when it cannot be sure', () => {
  const text = log('inside')
  assert.deepEqual(stepLog(text, AUDIT), [
    '##[group]Run node "actions/scripts/auditCheck.mjs"', '##[endgroup]', 'inside', '##[error]Process completed with exit code 1.',
  ])
  assert.equal(stepLog(text, { name: 'x' }), null, 'no step times')
  assert.equal(stepLog(text.replace('2026-12-30T14:00:15.5000000Z ', ''), AUDIT), null, 'a line with no timestamp')
  assert.equal(stepLog(text, { ...AUDIT, started_at: '2026-12-30T14:00:12Z' }), null, 'no audit header inside the step\'s time')
  const twice = text.replace('##[group]Run actionlint', '##[group]Run node "actions/scripts/auditCheck.mjs"')
  assert.equal(stepLog(twice, { ...AUDIT, completed_at: '2026-12-30T14:00:21Z' }), null, 'two audit headers inside the step\'s time')
  assert.equal(stepLog(text, { ...AUDIT, completed_at: '2026-12-30T14:00:13Z' }), null, 'the section runs on past the step\'s end')
  const last = text.replace(/\n[^\n]*##\[group\]Run actionlint[\s\S]*$/, '\n')
  assert.deepEqual(stepLog(last, AUDIT).at(-1), '##[error]Process completed with exit code 1.', 'the audit as the last step')
})

const override = { number: 9, url: 'u9', mergedAt: '2026-12-30T10:00:00Z', repository: { name: 'site' }, author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-x', title: 't', body: `- ${FIXED} (high): x` }
const NOW = '2026-12-31T00:00:00.000Z'
const SITE = new Set(['site'])

test('a failing update-branch is reported and the next PR is still updated', async () => {
  const api = github({
    merged: [override],
    open: { site: [pr(1), pr(2), pr(3, { isDraft: true })] },
    heads: { sha1: failedAudit(error(FIXED)), sha2: failedAudit(error(FIXED)) },
    updateFails: new Set([1]),
  })
  const lines = []
  const result = await updateBranchesPass({ api, repos: SITE, now: NOW, write: true, print: line => lines.push(line) })
  assert.deepEqual(result.prs.map(row => [row.number, row.status, row.error ?? row.reason]), [
    [1, 'failed', 'merge conflict between base and head (HTTP 422)'], [2, 'updated', undefined], [3, 'skipped', 'draft'],
  ])
  assert.deepEqual(lines, [
    `failed (merge conflict between base and head (HTTP 422)) CoderizeHQ/site#1 ${FIXED}`,
    `updated CoderizeHQ/site#2 ${FIXED}`,
    'skipped (draft) CoderizeHQ/site#3',
  ])
  const puts = api.calls.filter(([method]) => method === 'PUT')
  assert.deepEqual(puts, [
    ['PUT', 'repos/CoderizeHQ/site/pulls/1/update-branch', { expected_head_sha: 'sha1' }],
    ['PUT', 'repos/CoderizeHQ/site/pulls/2/update-branch', { expected_head_sha: 'sha2' }],
  ])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.passed, [], 'a repo with a failed update keeps its record, so the next pass tries it again')
})

test('each repo looks back to its own record, so a --repo pass never hides another repo\'s override', async () => {
  const blog = { ...override, number: 4, url: 'u4', repository: { name: 'blog' }, mergedAt: '2026-12-29T10:00:00Z' }
  const api = github({ merged: [override, blog], open: { site: [], blog: [] } })
  // site's last clean pass came after its override merged; blog has no record, so it looks back 7 days.
  const state = { updatePasses: { site: '2026-12-30T12:00:00.000Z' } }
  const result = await updateBranchesPass({ api, repos: new Set(['site', 'blog']), state, now: NOW, print: () => {} })
  assert.equal(result.since, '2026-12-24T00:00:00.000Z', 'the search starts from the earliest repo\'s since')
  assert.deepEqual(result.overridePrs.map(pr => [pr.repo, pr.number]), [['blog', 4]])
  assert.deepEqual(result.passed, ['blog', 'site'])
  const only = await updateBranchesPass({ api, repos: SITE, state, now: NOW, print: () => {} })
  assert.deepEqual(only.passed, ['site'], 'a filtered pass covers only its own repos')
})

test('a dry run lists what it would update and changes nothing', async () => {
  const api = github({ merged: [override], open: { site: [pr(1)] }, heads: { sha1: failedAudit(error(FIXED)) } })
  const result = await updateBranchesPass({ api, repos: SITE, now: NOW, print: () => {} })
  assert.deepEqual(result.prs.map(row => row.status), ['would-update'])
  assert.ok(!api.calls.some(([method]) => method === 'PUT'))
})

test('repos outside the filter, and repos with no override PR, are not listed', async () => {
  const api = github({ merged: [override], open: { site: [pr(1)] } })
  const result = await updateBranchesPass({ api, repos: new Set(['other']), now: NOW, print: () => {} })
  assert.deepEqual(result.prs, [])
  assert.equal(api.calls.length, 1)
})

test('a rate limit ends the pass and is reported', async () => {
  const api = github({ merged: [override], open: { site: [pr(1), pr(2)] } })
  api.rest = async () => { throw new RateLimitError('GitHub budget at 900, under 1000; pass stopped') }
  const result = await updateBranchesPass({ api, repos: SITE, now: NOW, write: true, print: () => {} })
  assert.equal(result.stopped, true)
  assert.deepEqual(result.prs, [])
  assert.deepEqual(result.errors, [{ repo: 'GitHub', reason: 'GitHub budget at 900, under 1000; pass stopped' }])
  assert.deepEqual(result.passed, [], 'a stopped pass records nothing')
})

test('an update whose answer takes the budget under 1000 is reported before the pass stops', async () => {
  const api = github({ merged: [override], open: { site: [pr(1), pr(2)] }, heads: { sha1: failedAudit(error(FIXED)), sha2: failedAudit(error(FIXED)) } })
  const rest = api.rest
  api.rest = async (path, opts) => {
    const answer = await rest(path, opts)
    if (opts?.method === 'PUT') throw new RateLimitError('GitHub budget at 999, under 1000; pass stopped', { completed: true })
    return answer
  }
  const lines = []
  const result = await updateBranchesPass({ api, repos: SITE, now: NOW, write: true, print: line => lines.push(line) })
  assert.equal(result.stopped, true)
  assert.deepEqual(result.prs.map(row => [row.number, row.status]), [[1, 'updated']])
  assert.deepEqual(lines, [`updated CoderizeHQ/site#1 ${FIXED}`, 'Error: GitHub budget at 999, under 1000; pass stopped'])
  assert.equal(api.calls.filter(([method]) => method === 'PUT').length, 1, 'no update after the stop')
  assert.deepEqual(result.passed, [])
  // A refused update (a rate limit answer, nothing done) is not reported as updated.
  const refused = github({ merged: [override], open: { site: [pr(1)] }, heads: { sha1: failedAudit(error(FIXED)) } })
  const refusedRest = refused.rest
  refused.rest = async (path, opts) => {
    if (opts?.method === 'PUT') throw new RateLimitError('API rate limit exceeded (HTTP 403)')
    return refusedRest(path, opts)
  }
  const stopped = await updateBranchesPass({ api: refused, repos: SITE, now: NOW, write: true, print: () => {} })
  assert.deepEqual(stopped.prs, [])
  assert.equal(stopped.stopped, true)
})

test('ghApi reads the budget from real response headers and stops under 1000', async () => {
  const answers = {
    'api -i --method GET ok': 'HTTP/2.0 200 OK\nX-Ratelimit-Remaining: 4000\n\n{"behind_by":2}',
    'api -i --method GET low': 'HTTP/2.0 200 OK\nX-Ratelimit-Remaining: 999\n\n{}',
  }
  const seen = []
  const api = ghApi(async args => {
    seen.push(args)
    const key = args.join(' ')
    if (key in answers) return answers[key]
    if (args[1] === 'graphql') return JSON.stringify({ data: { rateLimit: { remaining: 10 } } })
    if (key.includes('limited')) throw new Error('API rate limit exceeded for user (HTTP 403)')
    if (key.includes('update-branch')) return 'HTTP/2.0 202 Accepted\nX-Ratelimit-Remaining: 3000\n\n{"message":"Updating"}'
    throw new Error('gh: Not Found (HTTP 404)')
  })
  assert.deepEqual(await api.rest('ok'), { behind_by: 2 })
  await assert.rejects(api.rest('low'), err => err instanceof RateLimitError && err.completed === true)
  await assert.rejects(api.rest('limited'), err => err instanceof RateLimitError && err.completed === false)
  await assert.rejects(api.rest('missing'), err => !(err instanceof RateLimitError))
  await assert.rejects(api.graphql('query', { q: 'x', after: undefined }), RateLimitError)
  assert.deepEqual(seen.at(-1), ['api', 'graphql', '-f', 'query=query', '-f', 'q=x'])
  await api.rest('repos/o/r/pulls/1/update-branch', { method: 'PUT', fields: { expected_head_sha: 'abc' } })
  assert.deepEqual(seen.at(-1), ['api', '-i', '--method', 'PUT', 'repos/o/r/pulls/1/update-branch', '-f', 'expected_head_sha=abc'])
})
