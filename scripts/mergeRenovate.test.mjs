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
  githubApi,
  mergeRenovate,
  parseRequired,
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
  defaultBranch: 'main',
  files: ['pnpm-lock.yaml'],
  commits: [{ authorId: RENOVATE_ID, verified: true }],
  ...over,
})

const green = (over = {}) => ({
  sha: HEAD,
  runs: [
    { name: 'ci / ci-site', status: 'completed', conclusion: 'success' },
    { name: 'axe / axe', status: 'completed', conclusion: 'success' },
    { name: 'ci', status: 'completed', conclusion: 'skipped' },
    { name: 'axe', status: 'completed', conclusion: 'skipped' },
  ],
  statuses: [{ context: STABILITY, state: 'success' }],
  ...over,
})

const refuse = (p, c, re) => {
  const v = decide(p, c, DEFAULT_REQUIRED)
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
  refuse(pr({ baseRef: 'release' }), green(), /targets release, not the default branch main/)
  refuse(pr({ files: ['package.json', 'pnpm-lock.yaml'] }), green(), /changes package\.json, pnpm-lock\.yaml, not pnpm-lock\.yaml alone/)
  refuse(pr({ files: ['src/index.astro'] }), green(), /not pnpm-lock\.yaml alone/)
  refuse(pr({ files: [] }), green(), /changes no files/)
  refuse(pr({ commits: [{ authorId: RENOVATE_ID, verified: true }, { authorId: 7, verified: true }] }), green(), /not Renovate's verified commits/)
  refuse(pr({ commits: [{ authorId: RENOVATE_ID, verified: false }] }), green(), /not Renovate's verified commits/)
  refuse(pr({ commits: [] }), green(), /not Renovate's verified commits/)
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
  refuse(pr({ title: 'chore(deps): lock file maintenance' }), green(), /title .* isn't one Renovate gives a minor or patch update/)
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

test('a stale head (checks green on an older commit) is refused', () => {
  refuse(pr(), green({ sha: OLD }), /checks were read for a1a1a1a, not its head 65cf44f/)
})

test('a missing, pending or failing required check is refused, and so is any other failing check', () => {
  const without = (name) => green({ runs: green().runs.filter((r) => r.name !== name) })
  refuse(pr(), without('axe / axe'), /required check axe \/ axe hasn't reported on 65cf44f/)
  refuse(pr(), green({ statuses: [] }), /required check renovate\/stability-days hasn't reported/)
  refuse(pr(), green({ statuses: [{ context: STABILITY, state: 'pending' }] }), /required status renovate\/stability-days is pending/)
  const set = (name, fields) => green({ runs: green().runs.map((r) => (r.name === name ? { ...r, ...fields } : r)) })
  refuse(pr(), set('ci / ci-site', { status: 'in_progress', conclusion: null }), /required check ci \/ ci-site is in_progress/)
  refuse(pr(), set('ci / ci-site', { conclusion: 'failure' }), /required check ci \/ ci-site is failure/)
  // A same-named check from another App is not the ruleset's.
  refuse(pr(), set('ci / ci-site', { app: 'some-app' }), /required check ci \/ ci-site comes from some-app, not GitHub Actions/)
  assert.equal(decide(pr(), set('ci / ci-site', { app: 'github-actions' }), DEFAULT_REQUIRED).merge, true)
  // A skipped required check never passed.
  refuse(pr(), set('axe / axe', { conclusion: 'skipped' }), /required check axe \/ axe is skipped/)
  // Anything else on the commit failing or still running holds it too.
  const extra = (r) => green({ runs: [...green().runs, r] })
  refuse(pr(), extra({ name: 'lint', status: 'completed', conclusion: 'failure' }), /check lint is failure/)
  refuse(pr(), extra({ name: 'lint', status: 'queued', conclusion: null }), /check lint is queued/)
  refuse(pr(), green({ statuses: [...green().statuses, { context: 'other', state: 'error' }] }), /status other is error/)
  // The caller's list decides what's required.
  assert.equal(decide(pr(), without('axe / axe'), ['ci / ci-site']).merge, true)
})

test('checkProblems always requires renovate/stability-days', () => {
  assert.deepEqual(checkProblems(HEAD, green({ runs: [] }), []), [])
  assert.match(checkProblems(HEAD, green({ runs: [], statuses: [] }), [])[0], /stability-days/)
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

test('parseRequired reads the comma-separated input', () => {
  assert.deepEqual(parseRequired('ci / ci-site,axe / axe'), DEFAULT_REQUIRED)
  assert.deepEqual(parseRequired(' ci / ci-site , , axe / axe,ci / ci-site '), DEFAULT_REQUIRED)
  assert.throws(() => parseRequired(''), /names no check/)
  assert.throws(() => parseRequired(' , '), /names no check/)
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
    [`/repos/${REPO}/commits/${HEAD}/check-runs`]: { check_runs: green().runs },
    [`/repos/${REPO}/commits/${HEAD}/status`]: { state: 'success', statuses: [{ context: STABILITY, state: 'success' }] },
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

const runMain = async (gh, extra = {}) => {
  const lines = []
  const result = await mergeRenovate({
    api: githubApi('app-token', gh.fetchImpl),
    repo: REPO,
    sha: HEAD,
    branch: BRANCH,
    required: DEFAULT_REQUIRED,
    log: (l) => lines.push(l),
    ...extra,
  })
  return { result, lines }
}

test('main merges once, as a squash pinned to the head SHA, with the merge App token', async () => {
  const gh = fakeGitHub()
  const { result, lines } = await runMain(gh)
  assert.deepEqual(result, { merged: true, pr: 32, reason: result.reason })
  assert.equal(gh.merges.length, 1)
  assert.deepEqual(gh.merges[0], {
    path: `/repos/${REPO}/pulls/32/merge`,
    body: { merge_method: 'squash', sha: HEAD, commit_title: `${TITLE} (#32)` },
  })
  assert.ok(gh.calls.every((c) => c.auth === 'Bearer app-token'))
  assert.ok(lines.some((l) => /^Merging #32 at 65cf44f: /.test(l)))
  assert.ok(lines.some((l) => /^Merged #32/.test(l)))
})

test('main turns a refused merge (405, no bypass yet) into a warning, not a crash', async () => {
  const gh = fakeGitHub({ mergeStatus: 405, mergeBody: { message: 'Repository rule violations found' } })
  const { result, lines } = await runMain(gh)
  assert.equal(result.merged, false)
  assert.equal(result.refused, true)
  assert.equal(gh.merges.length, 1)
  assert.ok(lines.some((l) => l.startsWith('::warning::GitHub refused the merge of #32 (405: Repository rule violations found)')))
})

test('main crashes on a server error from the merge, so the run shows red', async () => {
  await assert.rejects(runMain(fakeGitHub({ mergeStatus: 502, mergeBody: { message: 'Bad Gateway' } })), /merging #32: 502/)
})

test('main logs a "no" and never merges', async () => {
  const gh = fakeGitHub({ files: [{ filename: 'package.json' }, { filename: 'pnpm-lock.yaml' }] })
  const { result, lines } = await runMain(gh)
  assert.equal(result.merged, false)
  assert.equal(gh.merges.length, 0)
  assert.match(lines[0], /^Not merging #32: it changes package\.json, pnpm-lock\.yaml/)
})

test('main refuses when the PR has moved past the event commit', async () => {
  const gh = fakeGitHub({ prOver: { head: { ref: BRANCH, sha: 'c3'.repeat(20), repo: { full_name: REPO } } } })
  const { result } = await runMain(gh)
  assert.equal(result.merged, false)
  assert.match(result.reason, /checks were read for 65cf44f, not its head c3c3c3c/)
  assert.equal(gh.merges.length, 0)
})

test('main finds no PR for another branch or commit, and checks its inputs', async () => {
  const gh = fakeGitHub()
  assert.match((await runMain(gh, { branch: 'renovate/other' })).result.reason, /no open PR from renovate\/other/)
  assert.match((await runMain(gh, { sha: OLD })).result.reason, /no open PR/)
  assert.match((await runMain(gh, { branch: 'main' })).result.reason, /main is not a renovate\/ branch/)
  assert.equal(gh.merges.length, 0)
  await assert.rejects(runMain(gh, { sha: 'abc' }), /isn't a 40-character commit SHA/)
  await assert.rejects(runMain(gh, { repo: 'not a repo' }), /isn't owner\/name/)
})

// The workflow: never the PR's code, the App token for this repo alone, and nothing from the event spliced into a shell.
const wf = readFileSync(new URL('../.github/workflows/merge-renovate.yml', import.meta.url), 'utf8')

test('merge-renovate.yml is a reusable workflow taking the merge App as two secrets, with no permissions by default', () => {
  assert.match(wf, /\non:\n  workflow_call:\n/)
  assert.match(wf, /\n    secrets:\n      MERGE_APP_CLIENT_ID:\n[^]*?required: true\n      MERGE_APP_KEY:\n[^]*?required: true\n/)
  assert.match(wf, /\npermissions: \{\}\n/)
  assert.match(wf, /\n    permissions:\n      contents: read\n      actions: read\n    steps:\n/)
  assert.doesNotMatch(wf, /write-all|id-token|pull_request_target/)
})

test('merge-renovate.yml checks out only CoderizeHQ/actions at its own commit, never the PR', () => {
  const checkouts = [...wf.matchAll(/uses: actions\/checkout@[^\n]+\n((?: {8}.+\n)+)/g)].map((m) => m[1])
  assert.equal(checkouts.length, 1)
  assert.match(checkouts[0], /repository: CoderizeHQ\/actions\n/)
  assert.match(checkouts[0], /ref: \$\{\{ steps\.self\.outputs\.sha \}\}\n/)
  assert.match(checkouts[0], /persist-credentials: false\n/)
  assert.doesNotMatch(wf, /head_sha \}\}\n\s+path|ref: \$\{\{ github\.event\.workflow_run/)
  assert.match(wf, /\n        run: node actions\/scripts\/mergeRenovate\.mjs\n/)
})

test('merge-renovate.yml mints the App token for the caller repo alone, with the least it needs', () => {
  const app = /uses: actions\/create-github-app-token@[0-9a-f]{40} # v\d+\.\d+\.\d+\n((?: {8}.+\n)+)/.exec(wf)
  assert.ok(app, 'create-github-app-token is pinned by SHA')
  assert.deepEqual(
    app[1].trim().split('\n').map((l) => l.trim()),
    [
      'id: app',
      'with:',
      'client-id: ${{ secrets.MERGE_APP_CLIENT_ID }}',
      'private-key: ${{ secrets.MERGE_APP_KEY }}',
      'owner: ${{ github.repository_owner }}',
      'repositories: ${{ github.event.repository.name }}',
      'permission-contents: write',
      'permission-pull-requests: read',
      'permission-checks: read',
      'permission-statuses: read',
    ],
  )
  // The token is minted after the checkout and the Node setup, and only the merge step gets it.
  assert.ok(wf.indexOf('create-github-app-token') > wf.indexOf('actions/checkout'))
  assert.equal(wf.match(/steps\.app\.outputs\.token/g).length, 1)
})

test('merge-renovate.yml runs only for a successful pull_request run of a renovate/ branch in this repo', () => {
  const guard = /\n    if: >-\n((?: {6}.+\n)+)/.exec(wf)[1]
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
  assert.equal(uses.length, 3)
  for (const u of uses) assert.match(u, /uses: [a-z-]+\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  const scripts = [...wf.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])
  assert.equal(scripts.length, 1)
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/)
  for (const line of wf.split('\n').filter((l) => /^\s+run: [^|]/.test(l))) assert.doesNotMatch(line, /\$\{\{/)
})
