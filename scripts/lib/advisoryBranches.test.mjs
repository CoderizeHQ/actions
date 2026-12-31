import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ghApi, ghsaIds, judgePr, mergedOverrides, overrideFix, RateLimitError, sinceFrom, stepLog, updateBranchesPass,
} from './advisoryBranches.mjs'

const FIXED = 'GHSA-p9q2-3w37-w9wr'
const OTHER = 'GHSA-23c5-xmqv-rm74'
const AUDIT = { name: 'Dependency audit', conclusion: 'failure', started_at: '2026-12-30T14:00:10Z', completed_at: '2026-12-30T14:00:20Z' }

/** A log in the runner's format: each line stamped, the audit step's lines inside its start and end. */
function log(...auditLines) {
  return [
    '2026-12-30T14:00:01.1000000Z ##[group]Run pnpm install',
    `2026-12-30T14:00:02.2000000Z noise naming ${OTHER} before the audit step`,
    '2026-12-30T14:00:10.4000000Z ##[group]Run node scripts/auditCheck.mjs',
    ...auditLines.map(line => `2026-12-30T14:00:15.5000000Z ${line}`),
    '2026-12-30T14:00:30.0000000Z ##[group]Run actionlint',
  ].join('\n')
}

function pr(number, extra = {}) {
  return {
    number, url: `https://github.com/CoderizeHQ/site/pull/${number}`, isDraft: false, isCrossRepository: false,
    headRefName: `feature/${number}`, headRefOid: `sha${number}`, baseRefName: 'main', ...extra,
  }
}

/**
 * A stubbed GitHub. `heads` maps a head sha to its runs, each `{ conclusion, jobs: [{ steps, log }] }`, and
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
      return { id: runId, workflow_id: run.workflow ?? 1 + i, status: run.status ?? 'completed', conclusion: run.conclusion }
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

test('ghsaIds finds each id once, in canonical case', () => {
  assert.deepEqual(ghsaIds(`fix ${FIXED} and ghsa-P9Q2-3W37-W9WR, ${OTHER}`), [FIXED, OTHER])
  assert.deepEqual(ghsaIds('GHSA-aaaa-bbbb-cccc is not a valid id'), [])
  assert.deepEqual(ghsaIds(undefined), [])
})

test('the pass looks back to the last recorded pass, else 7 days, across a month boundary', () => {
  assert.equal(sinceFrom({ lastUpdatePass: '2026-12-30T06:00:00.000Z' }, '2026-12-31T06:00:00.000Z'), '2026-12-30T06:00:00.000Z')
  assert.equal(sinceFrom({}, '2027-01-03T06:00:00.000Z'), '2026-12-27T06:00:00.000Z')
  assert.equal(sinceFrom({ lastUpdatePass: 'garbage' }, '2026-03-02T00:00:00.000Z'), '2026-02-23T00:00:00.000Z')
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
})

test('mergedOverrides searches the org once from the since time and keeps the override PRs', async () => {
  const api = github({ merged: [
    { number: 7, url: 'u7', mergedAt: 'm', repository: { name: 'site' }, author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-x', title: 't', body: FIXED },
    { number: 8, url: 'u8', mergedAt: 'm', repository: { name: 'site' }, author: { login: 'renovate' }, headRefName: 'renovate/x', title: 'chore(deps): update', body: '', files: { totalCount: 1, nodes: [{ path: 'package.json' }] } },
    {},
  ] })
  assert.deepEqual(await mergedOverrides(api, '2026-12-24T06:00:00.000Z'), [{ repo: 'site', number: 7, url: 'u7', mergedAt: 'm', ghsa: [FIXED] }])
  assert.deepEqual(api.calls, [['graphql', { q: 'org:CoderizeHQ is:pr is:merged merged:>=2026-12-24T06:00:00+00:00', after: undefined }]])
})

test('picked when the latest run failed its audit step on a fixed GHSA', async () => {
  const api = github({ heads: { sha1: failedAudit(`::error::minimatch 3.0.4: ${FIXED} [high] ReDoS`) } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: true, ghsa: [FIXED] })
})

test('skipped when the audit step names only other advisories', async () => {
  const api = github({ heads: { sha1: failedAudit(`::error::tar 6.0.0: ${OTHER} [high]`) } })
  const verdict = await judgePr(api, 'site', pr(1), fixed)
  assert.deepEqual(verdict, { pick: false, reason: `audit failed only on other advisories: ${OTHER}` })
})

test('an id elsewhere in the job log does not count: only the audit step\'s lines are read', async () => {
  const api = github({ heads: { sha1: failedAudit(`::error::tar 6.0.0: ${OTHER} [high]`) } })
  assert.equal((await judgePr(api, 'site', pr(1), new Set([OTHER]))).pick, true)
  const fromInstall = github({ heads: { sha1: failedAudit('::error::package.json has a problem') } })
  assert.equal((await judgePr(fromInstall, 'site', pr(1), new Set([OTHER]))).reason, 'audit log names no advisory')
})

test('skipped when another step failed and the audit did not', async () => {
  const lint = [{ conclusion: 'failure', jobs: [{ steps: [{ name: 'Lint', conclusion: 'failure' }, { ...AUDIT, conclusion: 'skipped' }] }] }]
  const api = github({ heads: { sha1: lint } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'failed outside the Dependency audit step' })
  assert.ok(!api.calls.some(([kind]) => kind === 'log'), 'no log read when the audit step did not fail')
})

test('only the latest run on the head counts', async () => {
  // An older failed audit run of the same workflow, then a green rerun.
  const api = github({ heads: { sha1: [...failedAudit(FIXED).map(run => ({ ...run, workflow: 5 })), { workflow: 5, conclusion: 'success' }] } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'no failed CI run' })
  const running = github({ heads: { sha1: [{ status: 'in_progress', conclusion: null }] } })
  assert.equal((await judgePr(running, 'site', pr(1), fixed)).reason, 'CI still running')
  assert.equal((await judgePr(github(), 'site', pr(1), fixed)).reason, 'no CI run on its head')
})

test('drafts, forks and renovate/ branches are skipped without a call', async () => {
  const api = github()
  assert.equal((await judgePr(api, 'site', pr(1, { isDraft: true }), fixed)).reason, 'draft')
  assert.equal((await judgePr(api, 'site', pr(2, { isCrossRepository: true }), fixed)).reason, 'fork')
  assert.equal((await judgePr(api, 'site', pr(3, { headRefName: 'renovate/minimatch-10.x' }), fixed)).reason, 'renovate branch')
  assert.deepEqual(api.calls, [])
})

test('skipped when the head is behind nothing', async () => {
  const api = github({ heads: { sha1: failedAudit(FIXED) }, behind: { sha1: 0 } })
  assert.deepEqual(await judgePr(api, 'site', pr(1), fixed), { pick: false, reason: 'already up to date with main' })
})

test('stepLog keeps the step\'s lines, and the whole log when the step has no times', () => {
  const text = log('inside')
  assert.match(stepLog(text, AUDIT), /inside/)
  assert.doesNotMatch(stepLog(text, AUDIT), /before the audit step|actionlint/)
  assert.equal(stepLog(text, { name: 'x' }), text)
})

const override = { number: 9, url: 'u9', mergedAt: 'm', repository: { name: 'site' }, author: { login: 'coderizehq-bot' }, headRefName: 'fix/advisories-x', title: 't', body: FIXED }

test('a failing update-branch is reported and the next PR is still updated', async () => {
  const api = github({
    merged: [override],
    open: { site: [pr(1), pr(2), pr(3, { isDraft: true })] },
    heads: { sha1: failedAudit(FIXED), sha2: failedAudit(FIXED) },
    updateFails: new Set([1]),
  })
  const lines = []
  const result = await updateBranchesPass({ api, since: 's', write: true, print: line => lines.push(line) })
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
})

test('a dry run lists what it would update and changes nothing', async () => {
  const api = github({ merged: [override], open: { site: [pr(1)] }, heads: { sha1: failedAudit(FIXED) } })
  const result = await updateBranchesPass({ api, since: 's', print: () => {} })
  assert.deepEqual(result.prs.map(row => row.status), ['would-update'])
  assert.ok(!api.calls.some(([method]) => method === 'PUT'))
})

test('repos outside the filter, and repos with no override PR, are not listed', async () => {
  const api = github({ merged: [override], open: { site: [pr(1)] } })
  const result = await updateBranchesPass({ api, repos: new Set(['other']), since: 's', print: () => {} })
  assert.deepEqual(result.prs, [])
  assert.equal(api.calls.length, 1)
})

test('a rate limit ends the pass and is reported', async () => {
  const api = github({ merged: [override], open: { site: [pr(1), pr(2)] } })
  api.rest = async () => { throw new RateLimitError('GitHub budget at 900, under 1000; pass stopped') }
  const result = await updateBranchesPass({ api, since: 's', write: true, print: () => {} })
  assert.equal(result.stopped, true)
  assert.deepEqual(result.prs, [])
  assert.deepEqual(result.errors, [{ repo: 'GitHub', reason: 'GitHub budget at 900, under 1000; pass stopped' }])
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
  await assert.rejects(api.rest('low'), RateLimitError)
  await assert.rejects(api.rest('limited'), RateLimitError)
  await assert.rejects(api.rest('missing'), err => !(err instanceof RateLimitError))
  await assert.rejects(api.graphql('query', { q: 'x', after: undefined }), RateLimitError)
  assert.deepEqual(seen.at(-1), ['api', 'graphql', '-f', 'query=query', '-f', 'q=x'])
  await api.rest('repos/o/r/pulls/1/update-branch', { method: 'PUT', fields: { expected_head_sha: 'abc' } })
  assert.deepEqual(seen.at(-1), ['api', '-i', '--method', 'PUT', 'repos/o/r/pulls/1/update-branch', '-f', 'expected_head_sha=abc'])
})
