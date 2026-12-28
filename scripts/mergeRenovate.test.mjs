import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { RENOVATE_ID } from '../release-check/dependencyCheck.mjs'
import {
  DEFAULT_REQUIRED,
  STABILITY,
  bodyUpdates,
  checkProblems,
  decide,
  decideRenovate,
  githubApi,
  isNewer,
  LOCKFILE_BRANCH,
  latestStatuses,
  lockfileProblem,
  mergeRenovate,
  prFacts,
  requiredChecks,
  titleKind,
  updateProblem,
} from './mergeRenovate.mjs'

// Modelled on CoderizeHQ/schapmaninsurance-com-web#32 (2026-12-17): Renovate's prettier 3.10.2 → 3.10.3, lockfile only,
// no labels, the three site checks green and renovate/stability-days a success status.
const REPO = 'CoderizeHQ/schapmaninsurance-com-web'
const HEAD = '65cf44f6fd1c8ffcc9015ec576a6f55462900c03'
const OLD = 'a1'.repeat(20)
const BRANCH = 'renovate/all-minor-patch'
const TITLE = 'chore(deps): update dependency prettier to v3.10.3'
const TABLE_HEAD =
  '| Package | Change | [Age](https://docs.renovatebot.com/merge-confidence/) | [Confidence](https://docs.renovatebot.com/merge-confidence/) |\n|---|---|---|---|\n'
const row = (name, from, to) =>
  `| [${name}](https://example.com) ([source](https://redirect.github.com/x/${name})) | [\`${from}\` → \`${to}\`](https://renovatebot.com/diffs/npm/${name}/${from}/${to}) | ![age](https://developer.mend.io/a) | ![confidence](https://developer.mend.io/c) |\n`
const body = (...rows) =>
  `This PR contains the following updates:\n\n${TABLE_HEAD}${rows.join('')}\n---\n\n### Release Notes\n\n🚦 **Automerge**: Enabled.\n`
const BODY = body(row('prettier', '3.10.2', '3.10.3'))

/** @returns {import('./mergeRenovate.mjs').Pr} */
const pr = (over = {}) => ({
  number: 32,
  state: 'open',
  draft: false,
  title: TITLE,
  body: BODY,
  author: { login: 'coderizehq-renovate[bot]', id: RENOVATE_ID },
  headRef: BRANCH,
  headSha: HEAD,
  headRepo: REPO,
  baseRepo: REPO,
  baseRef: 'main',
  files: ['pnpm-lock.yaml'],
  commits: [{ authorId: RENOVATE_ID, verified: true }],
  ...over,
})

const green = (over = {}) => ({
  sha: HEAD,
  runs: [
    { name: 'ci / ci-site', status: 'completed', conclusion: 'success', app: 'github-actions' },
    { name: 'axe / axe', status: 'completed', conclusion: 'success', app: 'github-actions' },
    { name: 'ci', status: 'completed', conclusion: 'skipped', app: 'github-actions' },
    { name: 'axe', status: 'completed', conclusion: 'skipped', app: 'github-actions' },
  ],
  statuses: [{ context: STABILITY, state: 'success', creatorId: RENOVATE_ID }],
  ...over,
})

const refuse = (p, c, re, required = DEFAULT_REQUIRED) => {
  const v = decide(p, c, required)
  assert.equal(v.merge, false, v.reason)
  assert.equal(v.reasons.length, 1, `exactly one reason: ${v.reason}`)
  assert.match(v.reason, re)
}

test('the #32 shape merges', () => {
  const v = decide(pr(), green(), DEFAULT_REQUIRED)
  assert.deepEqual(v.reasons, [])
  assert.equal(v.merge, true)
  assert.match(v.reason, /minor or patch update.*65cf44f/)
})

test('gh reports the author as app/coderizehq-renovate, with no user id: that is Renovate too', () => {
  assert.equal(decide(pr({ author: { login: 'app/coderizehq-renovate' } }), green(), DEFAULT_REQUIRED).merge, true)
})

test('each rule failing on its own refuses, with its reason', () => {
  refuse(pr({ author: { login: 'GilbertJames', id: 1 } }), green(), /not opened by Renovate's App \(author GilbertJames\)/)
  refuse(pr({ author: { login: 'renovate[bot]', id: 29139614 } }), green(), /not opened by Renovate's App/)
  // The right login with another user's id is not Renovate's App.
  refuse(pr({ author: { login: 'coderizehq-renovate[bot]', id: 42 } }), green(), /not opened by Renovate's App/)
  refuse(pr({ state: 'closed' }), green(), /it is closed, not open/)
  refuse(pr({ draft: true }), green(), /it is a draft/)
  refuse(pr({ headRef: 'feature/prettier' }), green(), /branch feature\/prettier is not a renovate\/ branch/)
  refuse(pr({ baseRef: 'release' }), green(), /targets release, not main/)
  refuse(pr({ files: ['package.json', 'pnpm-lock.yaml'] }), green(), /changes package\.json, pnpm-lock\.yaml, not pnpm-lock\.yaml alone/)
  refuse(pr({ files: ['src/index.astro'] }), green(), /not pnpm-lock\.yaml alone/)
  refuse(pr({ files: [] }), green(), /changes no files/)
  refuse(pr({ commits: [{ authorId: RENOVATE_ID, verified: true }, { authorId: 7, verified: true }] }), green(), /not Renovate's verified commits/)
  refuse(pr({ commits: [{ authorId: RENOVATE_ID, verified: false }] }), green(), /not Renovate's verified commits/)
  refuse(pr({ commits: [] }), green(), /not Renovate's verified commits/)
})

test('main is the only base, even where the default branch is another', () => {
  const raw = {
    number: 32,
    state: 'open',
    title: TITLE,
    body: BODY,
    user: { login: 'coderizehq-renovate[bot]', id: RENOVATE_ID },
    head: { ref: BRANCH, sha: HEAD, repo: { full_name: REPO } },
    base: { ref: 'release', repo: { full_name: REPO, default_branch: 'release' } },
  }
  const facts = prFacts(raw, [{ filename: 'pnpm-lock.yaml' }], [{ author: { id: RENOVATE_ID }, commit: { verification: { verified: true } } }])
  refuse(facts, green(), /targets release, not main/)
  // A PR into main merges whatever the default branch is.
  const intoMain = prFacts({ ...raw, base: { ref: 'main', repo: { full_name: REPO, default_branch: 'release' } } }, [{ filename: 'pnpm-lock.yaml' }], [{ author: { id: RENOVATE_ID }, commit: { verification: { verified: true } } }])
  assert.equal(decide(intoMain, green(), DEFAULT_REQUIRED).merge, true)
})

test('a downgrade or an unchanged version is refused', () => {
  refuse(pr({ title: 'chore(deps): update dependency prettier to v3.10.2', body: body(row('prettier', '3.10.3', '3.10.2')) }), green(), /prettier 3\.10\.3 → 3\.10\.2 is not an upgrade/)
  refuse(pr({ title: 'chore(deps): update dependency prettier to v3.10.3', body: body(row('prettier', '3.10.3', '3.10.3')) }), green(), /3\.10\.3 → 3\.10\.3 is not an upgrade/)
  refuse(pr({ title: 'chore(deps): update dependency prettier to v3.9.9', body: body(row('prettier', '3.10.0', '3.9.9')) }), green(), /is not an upgrade/)
  refuse(
    pr({ title: 'chore(deps): update all non-major dependencies', body: body(row('eslint', '10.16.0', '10.17.0'), row('turbo', '2.11.14', '2.11.13')) }),
    green(),
    /turbo 2\.11\.14 → 2\.11\.13 is not an upgrade/,
  )
  assert.equal(isNewer('3.10.2', '3.10.3'), true)
  assert.equal(isNewer('3.9.9', '3.10.0'), true)
  assert.equal(isNewer('3.10.3', '3.10.3'), false)
  assert.equal(isNewer('3.10.0', '3.9.9'), false)
})

test('a fork is refused, and so is a head repository that is gone', () => {
  refuse(pr({ headRepo: 'someone/schapmaninsurance-com-web' }), green(), /from another repository \(someone\/schapmaninsurance-com-web\)/)
  refuse(pr({ headRepo: null }), green(), /from another repository \(a deleted one\)/)
})

test('a major is refused, by title or by its table', () => {
  refuse(pr({ title: 'chore(deps): update dependency unpdf to v3', body: body(row('unpdf', '2.2.3', '3.0.0')) }), green(), /major update \(title/)
  refuse(pr({ title: 'chore(deps): update dependency astro to v6.0.0 (major)' }), green(), /major update/)
  refuse(pr({ title: 'chore(deps): update astro monorepo to v6 (major)' }), green(), /major update/)
  // A title that looks minor with a major in the table.
  refuse(pr({ body: body(row('prettier', '2.8.8', '3.10.3')) }), green(), /prettier 2\.8\.8 → 3\.10\.3 is a major update/)
  refuse(
    pr({ title: 'chore(deps): update all non-major dependencies', body: body(row('eslint', '10.16.0', '10.17.0'), row('astro', '5.9.0', '6.0.0')) }),
    green(),
    /astro 5\.9\.0 → 6\.0\.0 is a major update/,
  )
  // 0.x: a minor moves the API, as the weekly release check reads it.
  refuse(pr({ title: 'chore(deps): update dependency foo to v0.14.0', body: body(row('foo', '0.13.3', '0.14.0')) }), green(), /not a minor or patch update/)
  // An Update column, where Renovate adds one.
  const typed = '| Package | Update | Change |\n|---|---|---|\n| foo | major | `1.0.0` → `1.0.1` |\n'
  refuse(pr({ title: 'chore(deps): update dependency foo to v1.0.1', body: typed }), green(), /foo is a major update/)
})

test('a title or body that cannot be classified is refused', () => {
  refuse(pr({ title: 'chore(deps): update dependency prettier to ^3.10.3' }), green(), /isn't one Renovate gives/)
  refuse(pr({ title: 'chore(deps): pin dependencies' }), green(), /isn't one Renovate gives/)
  refuse(pr({ title: 'feat: update dependency prettier to v3.10.3' }), green(), /isn't one Renovate gives/)
  refuse(pr({ body: null }), green(), /can't be classified: its body is empty/)
  refuse(pr({ body: 'This PR contains the following updates:\n\nnothing tabled' }), green(), /no update table/)
  refuse(pr({ body: `> [!NOTE]\n> This PR body was truncated due to platform limits.\n\n${BODY}` }), green(), /truncated/)
  refuse(pr({ body: `${TABLE_HEAD}| prettier | 3.10.2 to 3.10.3 | x | y |\n` }), green(), /Change for prettier isn't "from → to"/)
  refuse(pr({ body: body(row('prettier', '^3.10.2', '^3.10.3')) }), green(), /isn't between two plain versions/)
  refuse(pr({ body: body(row('prettier', '3.10.2', '3.10.3-beta.1')) }), green(), /isn't between two plain versions/)
  refuse(pr({ body: `${TABLE_HEAD}\nno rows` }), green(), /has no rows/)
  // The title names one version; the table must move to it.
  refuse(pr({ body: body(row('prettier', '3.10.2', '3.10.4')) }), green(), /title names v3\.10\.3/)
})

// Modelled on CoderizeHQ/12voltsupplyhouse-com-web#36 (2026-12-28): Renovate's weekly lock file maintenance, whose
// renovate/stability-days status stays pending (Renovate never clears it there).
const LFM_TITLE = 'chore(deps): lock file maintenance'
const LFM_BODY =
  'This PR contains the following updates:\n\n| Update | Change |\n|---|---|\n| lockFileMaintenance | All locks refreshed |\n\n🔧 This Pull Request updates lock files to use the latest dependency versions.\n\n---\n'
const lfm = (over = {}) => pr({ number: 36, title: LFM_TITLE, body: LFM_BODY, headRef: LOCKFILE_BRANCH, ...over })
const pendingStability = (over = {}) => green({ statuses: [{ context: STABILITY, state: 'pending', creatorId: RENOVATE_ID }], ...over })

test('lock file maintenance merges with its stability status pending or absent', () => {
  for (const checks of [pendingStability(), green(), green({ statuses: [] })]) {
    const v = decide(lfm(), checks, DEFAULT_REQUIRED)
    assert.equal(v.merge, true, v.reason)
    assert.match(v.reason, /^lock file maintenance, lockfile only, every required check passed on 65cf44f/)
  }
  assert.deepEqual(titleKind(LFM_TITLE), { kind: 'lockfile' })
  assert.equal(lockfileProblem(LFM_BODY), null)
})

test('lock file maintenance keeps every other guard', () => {
  refuse(lfm({ headRef: 'renovate/all-minor-patch' }), pendingStability(), /lock file maintenance title is on renovate\/all-minor-patch, not renovate\/lock-file-maintenance/)
  refuse(lfm({ files: ['package.json', 'pnpm-lock.yaml'] }), pendingStability(), /not pnpm-lock\.yaml alone/)
  refuse(lfm({ author: { login: 'someone', id: 1 } }), pendingStability(), /not opened by Renovate's App/)
  refuse(lfm({ commits: [{ authorId: 1, verified: true }] }), pendingStability(), /not Renovate's verified commits/)
  refuse(lfm({ draft: true }), pendingStability(), /is a draft/)
  refuse(lfm({ headRepo: 'someone/fork' }), pendingStability(), /another repository/)
  refuse(lfm(), pendingStability({ sha: OLD }), /checks were read for a1a1a1a/)
  const set = (name, fields) => pendingStability({ runs: green().runs.map((r) => (r.name === name ? { ...r, ...fields } : r)) })
  refuse(lfm(), set('ci / ci-site', { conclusion: 'failure' }), /required check ci \/ ci-site is failure/)
  refuse(lfm(), set('axe / axe', { app: 'some-app' }), /comes from some-app, not GitHub Actions/)
  refuse(lfm(), pendingStability({ runs: green().runs.filter((r) => r.name !== 'axe / axe') }), /axe \/ axe hasn't reported/)
  const extra = pendingStability({ statuses: [...pendingStability().statuses, { context: 'other', state: 'failure', creatorId: 5 }] })
  refuse(lfm(), extra, /status other is failure/)
  // Only the exact title: anything else stays unreadable.
  refuse(lfm({ title: 'chore(deps): lock file maintenance [security]' }), green(), /isn't one Renovate gives/)
  refuse(lfm({ title: 'chore(deps): lock file maintenance (major)' }), green(), /major update/)
  // A minor/patch title on the lock file branch still needs the stability status.
  refuse(pr({ headRef: LOCKFILE_BRANCH }), pendingStability(), /required status renovate\/stability-days is pending/)
})

test("a lock file maintenance body must be Renovate's one-row table", () => {
  refuse(lfm({ body: null }), pendingStability(), /its body is empty/)
  refuse(lfm({ body: `> This PR body was truncated due to platform limits.\n${LFM_BODY}` }), pendingStability(), /truncated/)
  refuse(lfm({ body: 'All locks refreshed' }), pendingStability(), /no lock file maintenance table/)
  refuse(lfm({ body: '| Update | Change |\n| lockFileMaintenance | All locks refreshed |\n' }), pendingStability(), /no header separator/)
  refuse(lfm({ body: '| Update | Change |\n|---|---|\n| lockFileMaintenance | All locks refreshed |\n| major | `1.0.0` → `2.0.0` |\n' }), pendingStability(), /one lock file maintenance row/)
  refuse(lfm({ body: '| Update | Change |\n|---|---|\n| major | `1.0.0` → `2.0.0` |\n' }), pendingStability(), /one lock file maintenance row/)
  refuse(lfm({ body: BODY }), pendingStability(), /no lock file maintenance table/)
})

test('a stale head (checks green on an older commit) is refused', () => {
  refuse(pr(), green({ sha: OLD }), /checks were read for a1a1a1a, not its head 65cf44f/)
})

test('a missing, pending or failing required check is refused, and so is any other failing check', () => {
  const without = (name) => green({ runs: green().runs.filter((r) => r.name !== name) })
  refuse(pr(), without('axe / axe'), /required check axe \/ axe hasn't reported on 65cf44f/)
  const set = (name, fields) => green({ runs: green().runs.map((r) => (r.name === name ? { ...r, ...fields } : r)) })
  refuse(pr(), set('ci / ci-site', { status: 'in_progress', conclusion: null }), /required check ci \/ ci-site is in_progress/)
  refuse(pr(), set('ci / ci-site', { conclusion: 'failure' }), /required check ci \/ ci-site is failure/)
  // A skipped required check never passed.
  refuse(pr(), set('axe / axe', { conclusion: 'skipped' }), /required check axe \/ axe is skipped/)
  // Anything else on the commit failing or still running holds it too.
  const extra = (r) => green({ runs: [...green().runs, r] })
  refuse(pr(), extra({ name: 'lint', status: 'completed', conclusion: 'failure', app: 'github-actions' }), /check lint is failure/)
  refuse(pr(), extra({ name: 'lint', status: 'queued', conclusion: null, app: 'github-actions' }), /check lint is queued/)
  refuse(pr(), green({ statuses: [...green().statuses, { context: 'other', state: 'error', creatorId: 5 }] }), /status other is error/)
})

test('the ruleset checks must be GitHub Actions runs: no status, other App or missing App stands in', () => {
  const set = (name, fields) => green({ runs: green().runs.map((r) => (r.name === name ? { ...r, ...fields } : r)) })
  refuse(pr(), set('ci / ci-site', { app: 'some-app' }), /required check ci \/ ci-site comes from some-app, not GitHub Actions/)
  refuse(pr(), set('ci / ci-site', { app: null }), /required check ci \/ ci-site comes from no App, not GitHub Actions/)
  refuse(pr(), set('axe / axe', { app: undefined }), /required check axe \/ axe comes from no App/)
  // A successful status named like a ruleset job, with the job missing: refused twice over.
  const statusOnly = green({
    runs: green().runs.filter((r) => r.name !== 'axe / axe'),
    statuses: [...green().statuses, { context: 'axe / axe', state: 'success', creatorId: RENOVATE_ID }],
  })
  const v = decide(pr(), statusOnly, DEFAULT_REQUIRED)
  assert.equal(v.merge, false)
  assert.match(v.reason, /required check axe \/ axe is also a commit status/)
  assert.match(v.reason, /required check axe \/ axe hasn't reported/)
  // Even beside a passing run, a same-named status is refused.
  refuse(pr(), green({ statuses: [...green().statuses, { context: 'ci / ci-site', state: 'success', creatorId: 1 }] }), /ci \/ ci-site is also a commit status/)
})

test("renovate/stability-days must be Renovate's own successful status", () => {
  refuse(pr(), green({ statuses: [] }), /required status renovate\/stability-days hasn't reported/)
  refuse(pr(), green({ statuses: [{ context: STABILITY, state: 'pending', creatorId: RENOVATE_ID }] }), /required status renovate\/stability-days is pending/)
  refuse(pr(), green({ statuses: [{ context: STABILITY, state: 'success', creatorId: 41898282 }] }), /set by 41898282, not Renovate's App/)
  refuse(pr(), green({ statuses: [{ context: STABILITY, state: 'success' }] }), /set by an unknown creator, not Renovate's App/)
  // A GitHub Actions check run named like the status is not it, with or without the status.
  const run = { name: STABILITY, status: 'completed', conclusion: 'success', app: 'github-actions' }
  refuse(pr(), green({ runs: [...green().runs, run] }), /renovate\/stability-days is a check run, not only Renovate's status/)
  const v = decide(pr(), green({ runs: [...green().runs, run], statuses: [] }), DEFAULT_REQUIRED)
  assert.equal(v.merge, false)
  assert.match(v.reason, /stability-days hasn't reported/)
})

test('latestStatuses keeps the newest status of each context, with its creator', () => {
  const list = [
    { context: STABILITY, state: 'success', creator: { id: 41898282 } },
    { context: STABILITY, state: 'success', creator: { id: RENOVATE_ID } },
    { context: STABILITY, state: 'pending', creator: { id: RENOVATE_ID } },
    { context: 'other', state: 'success', creator: null },
  ]
  assert.deepEqual(latestStatuses(list), [
    { context: STABILITY, state: 'success', creatorId: 41898282 },
    { context: 'other', state: 'success', creatorId: null },
  ])
  // Someone else's later success over Renovate's own is refused.
  refuse(pr(), green({ statuses: latestStatuses(list) }), /not Renovate's App/)
  // Renovate's later success over its earlier pending passes.
  assert.equal(decide(pr(), green({ statuses: latestStatuses(list.slice(1)) }), DEFAULT_REQUIRED).merge, true)
})

test('a caller can only add required checks, never drop the ruleset ones', () => {
  const without = (name) => green({ runs: green().runs.filter((r) => r.name !== name) })
  refuse(pr(), without('axe / axe'), /axe \/ axe hasn't reported/)
  const v = decide(pr(), without('axe / axe'), ['ci / ci-site'])
  assert.equal(v.merge, false)
  assert.match(v.reason, /axe \/ axe hasn't reported/)
  assert.match(checkProblems(HEAD, without('ci / ci-site'), [])[0], /ci \/ ci-site hasn't reported/)
  // An added check is required too.
  refuse(pr(), green(), /unit hasn't reported/, ['unit'])
  assert.equal(decide(pr(), green({ runs: [...green().runs, { name: 'unit', status: 'completed', conclusion: 'success', app: 'github-actions' }] }), ['unit']).merge, true)
})

test('requiredChecks always holds the ruleset checks and adds the input', () => {
  assert.deepEqual(requiredChecks(''), DEFAULT_REQUIRED)
  assert.deepEqual(requiredChecks(undefined), DEFAULT_REQUIRED)
  assert.deepEqual(requiredChecks(' unit , , axe / axe,unit '), [...DEFAULT_REQUIRED, 'unit'])
  // Renovate's status is required as a status, never as a check run.
  assert.deepEqual(requiredChecks(STABILITY), DEFAULT_REQUIRED)
})

test('titleKind and bodyUpdates read Renovate titles and tables', () => {
  assert.deepEqual(titleKind(TITLE), { kind: 'single', name: 'prettier', version: '3.10.3' })
  assert.deepEqual(titleKind('chore(deps): update all non-major dependencies'), { kind: 'group' })
  assert.deepEqual(titleKind('chore(deps): update dependency vite to v7.1.12 [security]'), { kind: 'single', name: 'vite', version: '7.1.12' })
  assert.deepEqual(titleKind('chore(deps): update dependency unpdf to v3'), { kind: 'major' })
  assert.equal(titleKind(undefined), null)
  assert.deepEqual(bodyUpdates(BODY), { rows: [{ name: 'prettier', from: '3.10.2', to: '3.10.3', type: null }] })
  // The grouped PR (lapeerrealty-com-mono#33's shape) passes when every row is minor or patch.
  const group = body(row('@coderizehq/astro-kit', '1.0.0', '1.1.0'), row('eslint', '10.16.0', '10.17.0'), row('turbo', '2.11.13', '2.11.14'))
  assert.equal(updateProblem('chore(deps): update all non-major dependencies', group), null)
  assert.equal(bodyUpdates(group).rows.length, 3)
})

// A fake GitHub REST API over fetch: the PR #32 shape, its files, commits, check runs and status, and the merge call.
function fakeGitHub({ mergeStatus = 200, mergeBody = { merged: true, sha: 'b2'.repeat(20) }, prOver = {}, files = [{ filename: 'pnpm-lock.yaml' }] } = {}) {
  const calls = []
  const merges = []
  const raw = {
    number: 32,
    state: 'open',
    draft: false,
    title: TITLE,
    body: BODY,
    user: { login: 'coderizehq-renovate[bot]', id: RENOVATE_ID },
    head: { ref: BRANCH, sha: HEAD, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO, default_branch: 'main' } },
    ...prOver,
  }
  const routes = {
    [`/repos/${REPO}/commits/${HEAD}/pulls`]: [{ number: 32, state: 'open', head: raw.head }],
    [`/repos/${REPO}/pulls/32`]: raw,
    [`/repos/${REPO}/pulls/32/files`]: files,
    [`/repos/${REPO}/pulls/32/commits`]: [{ author: { id: RENOVATE_ID }, commit: { verification: { verified: true } } }],
    [`/repos/${REPO}/commits/${HEAD}/check-runs`]: { check_runs: green().runs.map(({ app, ...r }) => ({ ...r, app: { slug: app } })) },
    [`/repos/${REPO}/commits/${HEAD}/statuses`]: [
      { context: STABILITY, state: 'success', creator: { id: RENOVATE_ID } },
      { context: STABILITY, state: 'pending', creator: { id: RENOVATE_ID } },
    ],
  }
  const respond = (status, value) => ({ status, text: async () => (value === undefined ? '' : JSON.stringify(value)) })
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    calls.push({ method: init.method, path: u.pathname, auth: init.headers.authorization })
    if (init.method === 'PUT') {
      merges.push({ path: u.pathname, body: JSON.parse(init.body) })
      return respond(mergeStatus, mergeBody)
    }
    return u.pathname in routes ? respond(200, routes[u.pathname]) : respond(404, { message: 'Not Found' })
  }
  return { fetchImpl, calls, merges }
}

const runDecide = async (gh, extra = {}) => {
  const lines = []
  const result = await decideRenovate({
    api: githubApi('run-token', gh.fetchImpl),
    repo: REPO,
    sha: HEAD,
    branch: BRANCH,
    required: DEFAULT_REQUIRED,
    log: (l) => lines.push(l),
    ...extra,
  })
  return { result, lines }
}

const runMerge = async (gh, extra = {}) => {
  const lines = []
  const result = await mergeRenovate({
    api: githubApi('app-token', gh.fetchImpl),
    repo: REPO,
    pr: 32,
    sha: HEAD,
    title: TITLE,
    log: (l) => lines.push(l),
    ...extra,
  })
  return { result, lines }
}

test('decide says yes for the #32 shape, reads only, and never merges', async () => {
  const gh = fakeGitHub()
  const { result, lines } = await runDecide(gh)
  assert.equal(result.merge, true, result.reason)
  assert.equal(result.pr, 32)
  assert.equal(result.title, TITLE)
  assert.equal(gh.merges.length, 0)
  assert.ok(gh.calls.every((c) => c.method === 'GET' && c.auth === 'Bearer run-token'))
  assert.ok(gh.calls.some((c) => c.path === `/repos/${REPO}/commits/${HEAD}/statuses`))
  assert.ok(lines.some((l) => /^Merge #32 at 65cf44f: /.test(l)))
})

test('merge squash-merges once, pinned to the decided head SHA, with the merge App token', async () => {
  const gh = fakeGitHub()
  const { result, lines } = await runMerge(gh)
  assert.equal(result.merged, true)
  assert.equal(gh.merges.length, 1)
  assert.deepEqual(gh.merges[0], {
    path: `/repos/${REPO}/pulls/32/merge`,
    body: { merge_method: 'squash', sha: HEAD, commit_title: `${TITLE} (#32)` },
  })
  assert.deepEqual(gh.calls.map((c) => [c.method, c.auth]), [['PUT', 'Bearer app-token']])
  assert.ok(lines.some((l) => /^Merged #32 at 65cf44f/.test(l)))
  // A title can't carry a newline into the commit.
  const gh2 = fakeGitHub()
  await runMerge(gh2, { title: 'a\nb' })
  assert.equal(gh2.merges[0].body.commit_title, 'a b (#32)')
})

test('merge turns a refused merge (405, no bypass yet, or the head moved) into a warning, not a crash', async () => {
  const gh = fakeGitHub({ mergeStatus: 405, mergeBody: { message: 'Repository rule violations found' } })
  const { result, lines } = await runMerge(gh)
  assert.equal(result.merged, false)
  assert.equal(result.refused, true)
  assert.equal(gh.merges.length, 1)
  assert.ok(lines.some((l) => l.startsWith('::warning::GitHub refused the merge of #32 (405: Repository rule violations found)')))
})

test('merge crashes when GitHub won\'t take the token (401, 403), so a missing permission shows red', async () => {
  await assert.rejects(
    runMerge(fakeGitHub({ mergeStatus: 403, mergeBody: { message: 'Resource not accessible by integration' } })),
    /merging #32: 403 Resource not accessible by integration \(the merge token needs Contents and Pull requests write\)/,
  )
  await assert.rejects(runMerge(fakeGitHub({ mergeStatus: 401, mergeBody: { message: 'Bad credentials' } })), /merging #32: 401/)
})

test('merge crashes on a server error, so the run shows red, and checks its inputs', async () => {
  await assert.rejects(runMerge(fakeGitHub({ mergeStatus: 502, mergeBody: { message: 'Bad Gateway' } })), /merging #32: 502/)
  await assert.rejects(runMerge(fakeGitHub(), { pr: Number('') }), /isn't a PR number/)
  await assert.rejects(runMerge(fakeGitHub(), { sha: 'abc' }), /isn't a 40-character commit SHA/)
})

test('decide logs a "no"', async () => {
  const gh = fakeGitHub({ files: [{ filename: 'package.json' }, { filename: 'pnpm-lock.yaml' }] })
  const { result, lines } = await runDecide(gh)
  assert.equal(result.merge, false)
  assert.equal(gh.merges.length, 0)
  assert.match(lines[0], /^Not merging #32: it changes package\.json, pnpm-lock\.yaml/)
})

test('decide refuses when the PR has moved past the event commit', async () => {
  const gh = fakeGitHub({ prOver: { head: { ref: BRANCH, sha: 'c3'.repeat(20), repo: { full_name: REPO } } } })
  const { result } = await runDecide(gh)
  assert.equal(result.merge, false)
  assert.match(result.reason, /checks were read for 65cf44f, not its head c3c3c3c/)
})

test('decide finds no PR for another branch or commit, and checks its inputs', async () => {
  const gh = fakeGitHub()
  assert.match((await runDecide(gh, { branch: 'renovate/other' })).result.reason, /no open PR from renovate\/other/)
  assert.match((await runDecide(gh, { sha: OLD })).result.reason, /no open PR/)
  assert.match((await runDecide(gh, { branch: 'main' })).result.reason, /main is not a renovate\/ branch/)
  await assert.rejects(runDecide(gh, { sha: 'abc' }), /isn't a 40-character commit SHA/)
  await assert.rejects(runDecide(gh, { repo: 'not a repo' }), /isn't owner\/name/)
})


// The workflow: never the PR's code, the App token for this repo alone, and nothing from the event spliced into a shell.
const wf = readFileSync(new URL('../.github/workflows/merge-renovate.yml', import.meta.url), 'utf8')

// One job's text: from its `  <name>:` line to the next job or the end of the file.
const job = (name) => {
  const start = wf.indexOf(`\n  ${name}:\n`)
  assert.ok(start > wf.indexOf('\njobs:\n'), `job ${name}`)
  const next = wf.slice(start + 1).search(/\n {2}[a-z-]+:\n/)
  return next === -1 ? wf.slice(start) : wf.slice(start, start + 1 + next + 1)
}
const decideJob = job('decide')
const mergeJob = job('merge')
const readPermissions = /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n {6}pull-requests: read\n {6}checks: read\n {6}statuses: read\n {4}steps:\n/
// One step's text, by name, within a job's text.
const step = (text, name) => new RegExp(`- name: ${name}\\n((?: {8}.+\\n)+)`).exec(text)?.[1] ?? ''

test('merge-renovate.yml is a reusable workflow that takes no secrets, with no permissions by default', () => {
  assert.match(wf, /\non:\n  workflow_call:\n/)
  // B487-1: the merge App's key comes from the caller's main-only environment, never from a secret the caller passes.
  assert.doesNotMatch(wf.slice(wf.indexOf('\non:\n'), wf.indexOf('\npermissions: {}\n')), /\n {4}secrets:/)
  assert.doesNotMatch(wf, /secrets: inherit/)
  assert.match(wf, /\npermissions: \{\}\n/)
  assert.match(decideJob, readPermissions)
  assert.match(mergeJob, readPermissions)
  assert.match(wf, /\n      extra-checks:\n[^]*?default: ''\n/)
  assert.doesNotMatch(wf, /required-checks:/)
  assert.doesNotMatch(wf, /write-all|id-token|pull_request_target/)
})

test('the caller example in the header passes no secrets', () => {
  const header = wf.slice(0, wf.indexOf('\non:\n'))
  assert.match(header, /uses: CoderizeHQ\/actions\/\.github\/workflows\/merge-renovate\.yml@v1\n/)
  assert.doesNotMatch(header, /#\s+secrets:|\$\{\{ secrets\./)
})

test('only the merge job is in the renovate-merge environment, and only a yes from decide reaches it', () => {
  assert.equal(wf.split('\n').filter((l) => !l.trimStart().startsWith('#') && l.includes('environment:')).length, 1)
  assert.match(mergeJob, /\n {4}environment: renovate-merge\n/)
  assert.doesNotMatch(decideJob, /environment:/)
  assert.match(mergeJob, /\n {4}needs: decide\n {4}if: needs\.decide\.outputs\.merge == 'true'\n/)
  assert.match(decideJob, /\n {4}outputs:\n {6}merge: \$\{\{ steps\.decide\.outputs\.merge \}\}\n {6}sha: \$\{\{ steps\.self\.outputs\.sha \}\}\n/)
  // The decide job has no secret and no App token at all.
  assert.doesNotMatch(decideJob, /secrets\.|create-github-app-token|steps\.app/)
  // Each job is serialised per repository, in groups of its own, so a queued decision never cancels a pending merge.
  assert.match(decideJob, /\n {6}group: merge-renovate-\$\{\{ github\.repository \}\}\n {6}cancel-in-progress: false\n/)
  assert.match(mergeJob, /\n {6}group: merge-renovate-merge-\$\{\{ github\.repository \}\}\n {6}cancel-in-progress: false\n/)
})

test('merge-renovate.yml checks out only CoderizeHQ/actions at its own commit, never the PR', () => {
  const checkouts = [...wf.matchAll(/uses: actions\/checkout@[^\n]+\n((?: {8}.+\n)+)/g)].map((m) => m[1])
  assert.equal(checkouts.length, 2)
  for (const c of checkouts) {
    assert.match(c, /repository: CoderizeHQ\/actions\n/)
    assert.match(c, /persist-credentials: false\n/)
  }
  assert.match(decideJob, /\n {10}ref: \$\{\{ steps\.self\.outputs\.sha \}\}\n/)
  assert.match(mergeJob, /\n {10}ref: \$\{\{ needs\.decide\.outputs\.sha \}\}\n/)
  assert.doesNotMatch(wf, /head_sha \}\}\n\s+path|ref: \$\{\{ github\.event\.workflow_run/)
  assert.equal(wf.match(/\n        run: node actions\/scripts\/mergeRenovate\.mjs\n/g).length, 3)
})

test('merge-renovate.yml decides on the run token, again in the merge job, and mints the App token only for a yes, for the merge alone', () => {
  const decideEnv = [
    'MODE: decide',
    'GH_TOKEN: ${{ github.token }}',
    'REPO: ${{ github.repository }}',
    'HEAD_SHA: ${{ github.event.workflow_run.head_sha }}',
    'HEAD_BRANCH: ${{ github.event.workflow_run.head_branch }}',
    'EXTRA_CHECKS: ${{ inputs.extra-checks }}',
  ]
  for (const [text, name] of [
    [decideJob, 'Decide'],
    [mergeJob, 'Decide again'],
  ]) {
    const s = step(text, name)
    assert.match(s, /id: decide\n/, name)
    for (const line of decideEnv) assert.ok(s.includes(`${line}\n`), `${name}: ${line}`)
    assert.doesNotMatch(s, /secrets\.|steps\.app/, name)
  }

  const app = /uses: actions\/create-github-app-token@[0-9a-f]{40} # v\d+\.\d+\.\d+\n((?: {8}.+\n)+)/.exec(mergeJob)
  assert.ok(app, 'create-github-app-token is pinned by SHA, in the merge job')
  assert.deepEqual(
    app[1].trim().split('\n').map((l) => l.trim()),
    [
      'id: app',
      "if: steps.decide.outputs.merge == 'true'",
      'with:',
      'client-id: ${{ secrets.MERGE_APP_CLIENT_ID }}',
      'private-key: ${{ secrets.MERGE_APP_KEY }}',
      'owner: ${{ github.repository_owner }}',
      'repositories: ${{ github.event.repository.name }}',
      'permission-contents: write',
      'permission-pull-requests: write',
    ],
  )
  const mergeStep = step(mergeJob, 'Merge')
  assert.match(mergeStep, /if: steps\.decide\.outputs\.merge == 'true'\n/)
  assert.match(mergeStep, /MODE: merge\n/)
  assert.match(mergeStep, /GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \}\}\n/)
  assert.match(mergeStep, /HEAD_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \}\}\n/)
  assert.match(mergeStep, /PR: \$\{\{ steps\.decide\.outputs\.pr \}\}\n/)
  // In order: decide, the merge job, its fresh decision, then the token, then the merge; only the merge step gets the token.
  assert.ok(wf.indexOf('- name: Decide\n') < wf.indexOf('\n  merge:\n'))
  assert.ok(mergeJob.indexOf('- name: Decide again') < mergeJob.indexOf('create-github-app-token'))
  assert.ok(mergeJob.indexOf('create-github-app-token') < mergeJob.indexOf('- name: Merge'))
  assert.equal(wf.match(/create-github-app-token@/g).length, 1)
  assert.equal(wf.match(/steps\.app\.outputs\.token/g).length, 1)
  // Outside the header's caller example, the App's secrets appear only in the token step.
  assert.equal(wf.split('\n').filter((l) => !l.startsWith('#') && l.includes('secrets.MERGE_APP_')).length, 2)
})

test('merge-renovate.yml runs only for a successful pull_request run of a renovate/ branch in this repo', () => {
  const guard = /\n    if: >-\n((?: {6}.+\n)+)/.exec(decideJob)[1]
  for (const part of [
    "github.event_name == 'workflow_run'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'pull_request'",
    "startsWith(github.event.workflow_run.head_branch, 'renovate/')",
    'github.event.workflow_run.head_repository.full_name == github.repository',
  ]) {
    assert.ok(guard.includes(part), part)
  }
})

test('merge-renovate.yml pins every third-party action by SHA and splices nothing into a shell', () => {
  const uses = wf.match(/^ +(?:- )?uses: [^\n]+/gm)
  assert.equal(uses.length, 5)
  for (const u of uses) assert.match(u, /uses: [a-z-]+\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  const scripts = [...wf.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])
  assert.equal(scripts.length, 1)
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/)
  for (const line of wf.split('\n').filter((l) => /^\s+run: [^|]/.test(l))) assert.doesNotMatch(line, /\$\{\{/)
})
