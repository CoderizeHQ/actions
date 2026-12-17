import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { PLATFORM_ID, RENOVATE_ID } from '../release-check/dependencyCheck.mjs'
import { JAMES_ID, RELEASE_BOT_ID } from '../release-check/releaseCheck.mjs'
import {
  ACTIONS_APP_ID,
  checkProblems,
  decide,
  decideRelease,
  githubApi,
  holdProblems,
  jamesApproved,
  mergeRelease,
  rangeCommitProblems,
  releaseFiles,
  repoProblems,
} from './mergeRelease.mjs'

// Modelled on CoderizeHQ/dmarc-ws-mono#31 (2026-12-16): release 1.0.2 → 1.0.3 shipping one fix PR, #30, that James
// approved; here still open and labelled pending.
const REPO = 'CoderizeHQ/dmarc-ws-mono'
const HEAD = '7ad935db65edd993d3eb66b89bc5730cf2b32825'
const MAIN = '4e1e25476a7834b601be709431d47e8ae497f9d9'
const BASE_SHA = 'b0'.repeat(20)
const PR30_HEAD = 'c3'.repeat(20)
const BRANCH = 'release-please--branches--main--components--dmarc-ws-mono'
const TITLE = 'chore(main): release 1.0.3'
const PUBLISHED = '2026-12-05T15:00:00Z'

const changelog = {
  name: 'CHANGELOG.md',
  status: 'modified',
  patch:
    '@@ -1,5 +1,12 @@\n # Changelog\n \n+## [1.0.3](https://github.com/CoderizeHQ/dmarc-ws-mono/compare/v1.0.2...v1.0.3) (2026-12-16)\n+\n+\n+### Bug Fixes\n+\n+* **api:** keep outside text and reply-to out of staff alerts ([#30](x)) ([4e1e254](y))\n+\n ## [1.0.2](z) (2026-12-05)\n \n ',
}
const manifest = (from = '1.0.2', to = '1.0.3') => ({
  name: '.release-please-manifest.json',
  status: 'modified',
  patch: `@@ -1,3 +1,3 @@\n {\n-  ".": "${from}"\n+  ".": "${to}"\n }`,
})
const pkg = (name = 'package.json', from = '1.0.2', to = '1.0.3', extra = '') => ({
  name,
  status: 'modified',
  patch: `@@ -1,6 +1,6 @@\n {\n   "name": "dmarc-ws-mono",\n-  "version": "${from}",\n+  "version": "${to}",\n   "private": true,${extra}\n   "type": "module",`,
})

const releasePr = (over = {}) => ({
  number: 31,
  state: 'open',
  draft: false,
  title: TITLE,
  labels: ['autorelease: pending'],
  author: { login: 'coderizehq-release[bot]', id: RELEASE_BOT_ID },
  headRef: BRANCH,
  headSha: HEAD,
  headRepo: REPO,
  baseRepo: REPO,
  baseRef: 'main',
  changedFiles: 3,
  files: [manifest(), changelog, pkg()],
  commits: [{ sha: HEAD, authorId: RELEASE_BOT_ID, verified: true, parents: [MAIN] }],
  ...over,
})

const james = (state = 'APPROVED', commitId = PR30_HEAD) => ({ userId: JAMES_ID, login: 'GilbertJames', state, commitId })
const passed = [{ name: 'ci / ci-node', status: 'completed', conclusion: 'success' }]

/** The squash merge of a PR James approved: #30. */
const approvedCommit = (over = {}, prOver = {}) => ({
  sha: MAIN,
  parents: 1,
  authorId: 999,
  authorLogin: 'coderizehq-bot',
  message: 'fix(api): keep outside text and reply-to out of staff alerts (#30)',
  pr: {
    number: 30,
    merged: true,
    mergeSha: MAIN,
    baseRef: 'main',
    author: { login: 'coderizehq-bot', id: 999 },
    headRef: 'fix/staff-alerts',
    headSha: PR30_HEAD,
    title: 'fix(api): keep outside text and reply-to out of staff alerts',
    body: '',
    files: [{ name: 'apps/api/src/service/alerts.js', status: 'modified', patch: '+x' }],
    commits: [{ authorId: 999, verified: true }],
    checks: passed,
    statusState: 'pending',
    statusCount: 0,
    reviews: [james()],
    direct: null,
    ...prOver,
  },
  ...over,
})

const TABLE =
  '| Package | Change | Age | Confidence |\n|---|---|---|---|\n| [prettier](https://x) | [`3.10.2` → `3.10.3`](https://renovatebot.com/diffs/npm/prettier/3.10.2/3.10.3) | a | c |\n'
const LOCK_PATCH = "@@ -1 +1 @@\n-  prettier@3.10.2:\n+  prettier@3.10.3:\n-    resolution: {integrity: sha512-a}\n+    resolution: {integrity: sha512-b}"

/** The squash merge of Renovate's minor/patch lockfile PR, merged without James. */
const renovateCommit = (prOver = {}) => {
  const sha = 'd4'.repeat(20)
  return {
    sha,
    parents: 1,
    authorId: RENOVATE_ID,
    authorLogin: 'coderizehq-renovate[bot]',
    message: 'chore(deps): update dependency prettier to v3.10.3 (#29)',
    pr: {
      number: 29,
      merged: true,
      mergeSha: sha,
      baseRef: 'main',
      author: { login: 'coderizehq-renovate[bot]', id: RENOVATE_ID },
      headRef: 'renovate/all-minor-patch',
      headSha: 'e5'.repeat(20),
      title: 'chore(deps): update dependency prettier to v3.10.3',
      body: `This PR contains the following updates:\n\n${TABLE}`,
      files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: LOCK_PATCH }],
      commits: [{ authorId: RENOVATE_ID, verified: true }],
      checks: passed,
      statusState: 'success',
      statusCount: 1,
      reviews: [],
      direct: new Set(['prettier']),
      ...prOver,
    },
  }
}

const workflowSync = () => ({
  sha: 'f6'.repeat(20),
  parents: 1,
  authorId: PLATFORM_ID,
  authorLogin: 'coderizehq-platform[bot]',
  message: 'update .github/workflows/release.yml from platform',
  pr: null,
})

const headChecks = (over = {}) => ({
  sha: HEAD,
  required: [{ context: 'ci / ci-node', integrationId: ACTIONS_APP_ID }],
  runs: [
    { name: 'ci / ci-node', status: 'completed', conclusion: 'success', appId: ACTIONS_APP_ID },
    { name: 'image / push', status: 'completed', conclusion: 'skipped', appId: ACTIONS_APP_ID },
  ],
  statuses: [],
  ...over,
})

/** @returns {import('./mergeRelease.mjs').Facts} */
const facts = (over = {}) => ({
  repo: REPO,
  pr: releasePr(),
  main: { sha: MAIN, hasHeadParent: true },
  base: { tag: 'v1.0.2', sha: BASE_SHA, authorId: RELEASE_BOT_ID, latestTag: 'v1.0.2', publishedAt: PUBLISHED },
  range: { status: 'ahead', total: 1, commits: [approvedCommit()] },
  checks: headChecks(),
  weeklyRuns: [],
  ...over,
})

const range = (...commits) => ({ status: 'ahead', total: commits.length, commits })
const refuses = (f, pattern) => {
  const r = decide(f)
  assert.equal(r.merge, false, 'refused')
  assert.equal(r.reasons.length, 1, `exactly one reason, got: ${r.reasons.join(' | ')}`)
  assert.match(r.reasons[0], pattern)
}

test('merges a release whose every change James approved, with CI green', () => {
  const r = decide(facts())
  assert.equal(r.merge, true, r.reason)
  assert.match(r.reason, /release 1\.0\.3: James approved every change in it \(1 commit since v1\.0\.2/)
})

test('rule 1: only CoderizeHQ -web and -mono repos; never actions or platform', () => {
  assert.deepEqual(repoProblems('CoderizeHQ/schapmaninsurance-com-web'), [])
  assert.deepEqual(repoProblems(REPO), [])
  for (const repo of ['CoderizeHQ/actions', 'CoderizeHQ/platform']) {
    assert.match(repoProblems(repo)[0], /never released this way/)
    const r = decide(facts({ repo }))
    assert.equal(r.merge, false)
    assert.match(r.reason, /never released this way/)
  }
  for (const repo of ['CoderizeHQ/renovate-config', 'CoderizeHQ/foo-web-app', 'SomeoneElse/foo-com-web', 'CoderizeHQ/Foo-Web', 'CoderizeHQ/-web']) {
    refuses(facts({ repo }), /is not a CoderizeHQ site \(-web\) or app \(-mono\) repository/)
  }
})

test('rule 2: each part of the release PR refuses on its own', () => {
  const cases = [
    [{ author: { login: 'GilbertJames', id: JAMES_ID } }, /not opened by the release App/],
    [{ author: { login: 'coderizehq-release[bot]', id: 1 } }, /not opened by the release App/],
    [{ title: 'chore(main): release 1.0.3 and more' }, /is not "chore\(main\): release X\.Y\.Z"/],
    [{ labels: ['autorelease: tagged'] }, /not labelled "autorelease: pending"/],
    [{ labels: [] }, /not labelled/],
    [{ headRef: 'release-please--branches--next' }, /not Release Please's branch for main/],
    [{ headRef: 'feature/release' }, /not Release Please's branch/],
    [{ headRepo: 'someone/dmarc-ws-mono' }, /comes from another repository/],
    [{ headRepo: null }, /comes from another repository \(a deleted one\)/],
    [{ baseRef: 'next' }, /targets next, not main/],
    [{ state: 'closed' }, /is closed, not open/],
    [{ draft: true }, /is a draft/],
    [{ commits: [{ sha: HEAD, authorId: 999, verified: true, parents: [MAIN] }] }, /release App's one verified commit/],
    [{ commits: [{ sha: HEAD, authorId: RELEASE_BOT_ID, verified: false, parents: [MAIN] }] }, /release App's one verified commit/],
  ]
  for (const [over, pattern] of cases) refuses(facts({ pr: releasePr(over) }), pattern)
  // The title's version must also be the manifest's and package.json's.
  const r = decide(facts({ pr: releasePr({ title: 'chore(main): release 1.0.4' }) }))
  assert.equal(r.merge, false)
  assert.match(r.reason, /not the title's 1\.0\.4/)
  // The plain release-please--branches--main branch is Release Please's too.
  assert.equal(decide(facts({ pr: releasePr({ headRef: 'release-please--branches--main' }) })).merge, true)
  refuses(facts({ main: { sha: MAIN, hasHeadParent: false } }), /not built on a commit of main/)
})

test('rule 3: a version-only package.json diff passes; any other field, or any other file, refuses', () => {
  assert.deepEqual(releaseFiles(releasePr()), { problems: [], from: '1.0.2', to: '1.0.3' })
  refuses(facts({ pr: releasePr({ files: [manifest(), changelog, pkg('package.json', '1.0.2', '1.0.3', '\n-  "private": true,\n+  "private": false,')] }) }), /package\.json changes more than its "version" line/)
  refuses(
    facts({ pr: releasePr({ files: [manifest(), changelog, { name: 'package.json', status: 'modified', patch: '@@ -5 +5 @@\n-    "build": "a"\n+    "build": "b"' }] }) }),
    /package\.json changes more than its "version" line/,
  )
  // A workspace package.json moving only its version passes too.
  const nested = releasePr({ changedFiles: 4, files: [manifest(), changelog, pkg(), pkg('apps/web/package.json', '0.1.0', '0.1.1')] })
  assert.deepEqual(releaseFiles(nested).problems, [])
  refuses(facts({ pr: releasePr({ changedFiles: 4, files: [manifest(), changelog, pkg(), { name: 'src/index.js', status: 'modified', patch: '+x' }] }) }), /changes src\/index\.js, which is not a release file/)
  refuses(facts({ pr: releasePr({ changedFiles: 4, files: [manifest(), changelog, pkg(), { name: 'apps/web/package.json', status: 'added', patch: '+{}' }] }) }), /adds apps\/web\/package\.json/)
  refuses(facts({ pr: releasePr({ files: [manifest(), changelog, { ...pkg(), patch: null }] }) }), /no diff for package\.json/)
  refuses(facts({ pr: releasePr({ files: [manifest(), { ...changelog, patch: `${changelog.patch}\n-## old` }, pkg()] }) }), /CHANGELOG\.md diff does more than add lines/)
  refuses(facts({ pr: releasePr({ changedFiles: 5 }) }), /lists 3 of its 5 changed files/)
  refuses(facts({ pr: releasePr({ changedFiles: 2, files: [manifest(), changelog] }) }), /doesn't change package\.json/)
  refuses(facts({ pr: releasePr({ files: [manifest(), changelog, pkg('package.json', '1.0.2', '1.0.4')] }) }), /package\.json's version becomes 1\.0\.4, not the title's 1\.0\.3/)
  const twoKeys = { ...manifest(), patch: '@@ -1,4 +1,4 @@\n {\n-  ".": "1.0.2",\n+  ".": "1.0.3",\n-  "apps/web": "0.1.0"\n+  "apps/web": "0.1.1"\n }' }
  const r = decide(facts({ pr: releasePr({ files: [twoKeys, changelog, pkg()] }) }))
  assert.equal(r.merge, false)
  assert.match(r.reason, /manifest\.json diff does more than move one version/)
})

test('rule 4: a release with a commit James did not approve is refused', () => {
  refuses(facts({ range: range(approvedCommit({}, { reviews: [] })) }), /#30 \(by coderizehq-bot\) was not approved by GilbertJames at its merged head/)
  // An approval of an earlier head doesn't count.
  refuses(facts({ range: range(approvedCommit({}, { reviews: [james('APPROVED', 'aa'.repeat(20))] })) }), /was not approved by GilbertJames/)
  // Someone else's approval, or one by a look-alike login, doesn't count.
  refuses(facts({ range: range(approvedCommit({}, { reviews: [{ ...james(), userId: 1 }] })) }), /was not approved/)
  refuses(facts({ range: range(approvedCommit({}, { reviews: [{ ...james(), login: 'GilbertJames2' }] })) }), /was not approved/)
  // A later request for changes, or a dismissal, undoes it; a later comment doesn't.
  refuses(facts({ range: range(approvedCommit({}, { reviews: [james(), james('CHANGES_REQUESTED')] })) }), /was not approved/)
  refuses(facts({ range: range(approvedCommit({}, { reviews: [james('DISMISSED')] })) }), /was not approved/)
  assert.equal(decide(facts({ range: range(approvedCommit({}, { reviews: [james(), james('COMMENTED')] })) })).merge, true)
  // One good commit and one bad one: still refused.
  const r = decide(facts({ range: range(approvedCommit(), approvedCommit({ sha: 'ab'.repeat(20) }, { number: 41, mergeSha: 'ab'.repeat(20), reviews: [] })) }))
  assert.equal(r.merge, false)
  assert.match(r.reason, /#41 .* was not approved/)
})

test('rule 4: a platform workflow sync in the range holds the release for James', () => {
  refuses(facts({ range: range(approvedCommit(), workflowSync()) }), /platform's workflow sync \("update \.github\/workflows\/release\.yml from platform"\), which leaves the release for James by design/)
  // A direct push by anyone else, and platform's other syncs, refuse too.
  refuses(facts({ range: range({ ...workflowSync(), authorId: 5, authorLogin: 'someone', message: 'hotfix' }) }), /not the squash merge of a pull request \(a direct push by someone: "hotfix"\)/)
  refuses(facts({ range: range({ ...workflowSync(), message: 'update renovate.json from platform' }) }), /not the squash merge of a pull request/)
})

test("rule 4: Renovate's minor or patch lockfile PR passes without James; a major or a broader one refuses", () => {
  assert.equal(decide(facts({ range: range(renovateCommit(), approvedCommit()) })).merge, true)
  assert.deepEqual(rangeCommitProblems(renovateCommit()), [])
  refuses(facts({ range: range(renovateCommit({ title: 'chore(deps): update dependency prettier to v4' })) }), /#29 \(Renovate's, without James's approval\): it is a major update/)
  refuses(facts({ range: range(renovateCommit({ files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: LOCK_PATCH }, { name: 'package.json', status: 'modified', patch: '+x' }] })) }), /not pnpm-lock\.yaml alone/)
  refuses(facts({ range: range(renovateCommit({ commits: [{ authorId: RENOVATE_ID, verified: true }, { authorId: 5, verified: true }] })) }), /not Renovate's verified commits/)
  refuses(facts({ range: range(renovateCommit({ headRef: 'lockfile' })) }), /not from a renovate\/ branch/)
  // The weekly release's lockfile rules apply too: a direct package moving a major inside a "minor" PR refuses.
  refuses(facts({ range: range(renovateCommit({ files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: '-  prettier@3.10.2:\n+  prettier@4.0.0:' }] })) }), /#29: prettier 3\.10\.2 → 4\.0\.0 is not a minor or patch update/)
  // A Renovate major that James approved is a James-approved PR.
  assert.deepEqual(rangeCommitProblems(renovateCommit({ title: 'chore(deps): update dependency prettier to v4', reviews: [james('APPROVED', 'e5'.repeat(20))] })), [])
})

test('rule 4: failing checks, a merge commit, a base other than main, and an unreadable range refuse', () => {
  refuses(facts({ range: range(approvedCommit({}, { checks: [{ name: 'ci / ci-node', status: 'completed', conclusion: 'failure' }] })) }), /#30: check ci \/ ci-node is failure/)
  refuses(facts({ range: range(approvedCommit({}, { checks: [] })) }), /#30 has no checks/)
  refuses(facts({ range: range(approvedCommit({}, { statusCount: 1, statusState: 'failure' })) }), /#30: its commit status is failure/)
  refuses(facts({ range: range(approvedCommit({ parents: 2 })) }), /is a merge commit/)
  refuses(facts({ range: range(approvedCommit({}, { baseRef: 'next' })) }), /#30 was merged into next, not main/)
  refuses(facts({ range: range(approvedCommit({}, { mergeSha: 'ff'.repeat(20) })) }), /is not the merge of #30/)
  refuses(facts({ range: { status: 'ahead', total: 2, commits: [approvedCommit()] } }), /listed 1 of the 2 commits/)
  refuses(facts({ range: { status: 'diverged', total: 0, commits: [] } }), /main is not ahead of v1\.0\.2 \(GitHub says diverged\)/)
  refuses(facts({ base: { ...facts().base, latestTag: 'v1.0.1' } }), /the latest release is v1\.0\.1, not v1\.0\.2/)
  refuses(facts({ base: { ...facts().base, authorId: JAMES_ID } }), /release v1\.0\.2 was not made by the release App/)
  refuses(facts({ base: null }), /there is no release v1\.0\.2 to compare with/)
})

test('rule 5: every required check passed on the head, and nothing else is failing or running', () => {
  refuses(facts({ checks: headChecks({ runs: [] }) }), /required check ci \/ ci-node hasn't reported/)
  refuses(facts({ checks: headChecks({ runs: [{ name: 'ci / ci-node', status: 'completed', conclusion: 'failure', appId: ACTIONS_APP_ID }] }) }), /required check ci \/ ci-node is failure/)
  refuses(facts({ checks: headChecks({ runs: [{ name: 'ci / ci-node', status: 'in_progress', conclusion: null, appId: ACTIONS_APP_ID }] }) }), /required check ci \/ ci-node is in_progress/)
  refuses(facts({ checks: headChecks({ runs: [{ name: 'ci / ci-node', status: 'completed', conclusion: 'success', appId: 42 }] }) }), /comes from App 42, not 15368/)
  refuses(facts({ checks: headChecks({ runs: [...headChecks().runs, { name: 'axe / axe', status: 'queued', conclusion: null, appId: ACTIONS_APP_ID }] }) }), /check axe \/ axe is queued/)
  refuses(facts({ checks: headChecks({ statuses: [{ context: 'deploy', state: 'failure' }] }) }), /status deploy is failure/)
  refuses(facts({ checks: headChecks({ statuses: [{ context: 'ci / ci-node', state: 'success' }] }) }), /also a commit status/)
  refuses(facts({ checks: headChecks({ required: [] }) }), /require no status check/)
  refuses(facts({ checks: headChecks({ sha: 'aa'.repeat(20) }) }), /checks were read for aaaaaaa, not its head 7ad935d/)
  assert.deepEqual(checkProblems(HEAD, headChecks()), [])
})

test('rule 6: a weekly release run since the last release that failed (a hold) or is running refuses', () => {
  const run = (over = {}) => ({ path: '.github/workflows/release.yml', event: 'schedule', status: 'completed', conclusion: 'failure', createdAt: '2026-12-08T09:37:00Z', url: 'https://github.com/x/runs/1', ...over })
  refuses(facts({ weeklyRuns: [run()] }), /weekly release run https:\/\/github\.com\/x\/runs\/1 failed since the last release: it may be held for James/)
  refuses(facts({ weeklyRuns: [run({ path: '.github/workflows/release-icrotary-com.yml', event: 'repository_dispatch', status: 'in_progress', conclusion: null })] }), /still in_progress/)
  // A run before the last release, a successful one, or another workflow's doesn't count.
  assert.deepEqual(holdProblems([run({ createdAt: '2026-12-01T09:37:00Z' }), run({ conclusion: 'success' }), run({ path: '.github/workflows/ci.yml' }), run({ event: 'push' })], PUBLISHED), [])
  assert.match(holdProblems([], null)[0], /can't be ruled out/)
})

test('jamesApproved reads his last non-comment review at the head', () => {
  assert.equal(jamesApproved([james()], PR30_HEAD), true)
  assert.equal(jamesApproved([james('CHANGES_REQUESTED'), james()], PR30_HEAD), true)
  assert.equal(jamesApproved([], PR30_HEAD), false)
  assert.equal(jamesApproved(undefined, PR30_HEAD), false)
})

// --- The reader and the two steps, on a fake GitHub REST API ---

function fakeGitHub({ mainNow = MAIN, mergeStatus = 200, prOver = {}, reviews = [{ user: { id: JAMES_ID, login: 'GilbertJames' }, state: 'APPROVED', commit_id: PR30_HEAD }], weekly = [] } = {}) {
  const calls = []
  const merges = []
  const raw = {
    number: 31,
    state: 'open',
    draft: false,
    title: TITLE,
    labels: [{ name: 'autorelease: pending' }],
    user: { login: 'coderizehq-release[bot]', id: RELEASE_BOT_ID },
    head: { ref: BRANCH, sha: HEAD, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    changed_files: 3,
    ...prOver,
  }
  const file = (f) => ({ filename: f.name, status: f.status, patch: f.patch })
  const routes = {
    [`/repos/${REPO}/commits/${HEAD}/pulls`]: [{ number: 31, state: 'open', head: raw.head }],
    [`/repos/${REPO}/pulls/31`]: raw,
    [`/repos/${REPO}/pulls/31/files`]: [manifest(), changelog, pkg()].map(file),
    [`/repos/${REPO}/pulls/31/commits`]: [{ sha: HEAD, author: { id: RELEASE_BOT_ID }, commit: { verification: { verified: true } }, parents: [{ sha: MAIN }] }],
    [`/repos/${REPO}/branches/main`]: { commit: { sha: mainNow } },
    [`/repos/${REPO}/compare/${MAIN}...${MAIN}`]: { status: 'identical', total_commits: 0, commits: [] },
    [`/repos/${REPO}/rules/branches/main`]: [
      { type: 'pull_request', parameters: {} },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci / ci-node', integration_id: ACTIONS_APP_ID }] } },
    ],
    [`/repos/${REPO}/commits/${HEAD}/check-runs`]: { check_runs: [{ name: 'ci / ci-node', status: 'completed', conclusion: 'success', app: { id: ACTIONS_APP_ID } }] },
    [`/repos/${REPO}/commits/${HEAD}/statuses`]: [],
    [`/repos/${REPO}/releases/tags/v1.0.2`]: { tag_name: 'v1.0.2', author: { id: RELEASE_BOT_ID }, published_at: PUBLISHED },
    [`/repos/${REPO}/releases/latest`]: { tag_name: 'v1.0.2' },
    [`/repos/${REPO}/commits/v1.0.2`]: { sha: BASE_SHA },
    [`/repos/${REPO}/compare/${BASE_SHA}...${MAIN}`]: {
      status: 'ahead',
      total_commits: 1,
      commits: [{ sha: MAIN, parents: [{ sha: BASE_SHA }], author: { id: 999, login: 'coderizehq-bot' }, commit: { message: 'fix(api): staff alerts (#30)' } }],
    },
    [`/repos/${REPO}/commits/${MAIN}/pulls`]: [
      { number: 30, merged_at: '2026-12-16T10:00:00Z', merge_commit_sha: MAIN, base: { ref: 'main' }, user: { login: 'coderizehq-bot', id: 999 }, head: { ref: 'fix/x', sha: PR30_HEAD }, title: 'fix(api): staff alerts', body: '' },
    ],
    [`/repos/${REPO}/pulls/30/files`]: [{ filename: 'apps/api/src/a.js', status: 'modified', patch: '+x' }],
    [`/repos/${REPO}/pulls/30/commits`]: [{ author: { id: 999 }, commit: { verification: { verified: true } } }],
    [`/repos/${REPO}/pulls/30/reviews`]: reviews,
    [`/repos/${REPO}/commits/${PR30_HEAD}/check-runs`]: { check_runs: [{ name: 'ci / ci-node', status: 'completed', conclusion: 'success' }] },
    [`/repos/${REPO}/commits/${PR30_HEAD}/status`]: { state: 'pending', total_count: 0 },
    [`/repos/${REPO}/actions/runs`]: { workflow_runs: weekly },
  }
  const respond = (status, value) => ({ status, text: async () => (value === undefined ? '' : JSON.stringify(value)) })
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    calls.push({ method: init.method, path: u.pathname, search: u.search, auth: init.headers.authorization })
    if (init.method === 'PUT') {
      merges.push({ path: u.pathname, body: JSON.parse(init.body) })
      return respond(mergeStatus, mergeStatus === 200 ? { merged: true, sha: 'ab'.repeat(20) } : { message: 'Base branch policy prohibits the merge' })
    }
    return u.pathname in routes ? respond(200, routes[u.pathname]) : respond(404, { message: 'Not Found' })
  }
  return { fetchImpl, calls, merges }
}

const runDecide = async (gh, extra = {}) => {
  const lines = []
  const result = await decideRelease({ api: githubApi('run-token', gh.fetchImpl), repo: REPO, sha: HEAD, branch: BRANCH, log: (l) => lines.push(l), ...extra })
  return { result, lines }
}

test('decideRelease reads the PR, its range and its checks, and says yes without writing anything', async () => {
  const gh = fakeGitHub()
  const { result, lines } = await runDecide(gh)
  assert.equal(result.merge, true, result.reason)
  assert.equal(result.pr, 31)
  assert.equal(result.title, TITLE)
  assert.equal(result.main, MAIN)
  assert.match(lines.at(-1), /^Merge #31 at 7ad935d onto main 4e1e254/)
  assert.ok(gh.calls.every((c) => c.method === 'GET' && c.auth === 'Bearer run-token'), 'only reads, on the run token')
  assert.equal(gh.merges.length, 0)
  // The weekly runs are read since the last release, one event at a time.
  const runs = gh.calls.filter((c) => c.path.endsWith('/actions/runs')).map((c) => new URLSearchParams(c.search))
  assert.deepEqual(runs.map((q) => q.get('event')), ['schedule', 'workflow_dispatch', 'repository_dispatch'])
  assert.ok(runs.every((q) => q.get('branch') === 'main' && q.get('created') === `>=${PUBLISHED}`))
})

test('decideRelease says no for an unapproved change, a hold, actions or platform, or another branch', async () => {
  let r = await runDecide(fakeGitHub({ reviews: [] }))
  assert.equal(r.result.merge, false)
  assert.match(r.result.reason, /#30 .* was not approved by GilbertJames/)
  const hold = { id: 9, path: '.github/workflows/release.yml', event: 'schedule', status: 'completed', conclusion: 'failure', created_at: '2026-12-08T09:37:05Z', html_url: 'https://github.com/x/runs/9' }
  r = await runDecide(fakeGitHub({ weekly: [hold] }))
  assert.equal(r.result.merge, false)
  assert.match(r.result.reason, /runs\/9 failed since the last release/)
  for (const repo of ['CoderizeHQ/actions', 'CoderizeHQ/platform']) {
    const gh = fakeGitHub()
    r = await runDecide(gh, { repo })
    assert.equal(r.result.merge, false)
    assert.match(r.result.reason, /never released this way/)
    assert.equal(gh.calls.length, 0, 'nothing is read for a repository that is never released this way')
  }
  r = await runDecide(fakeGitHub(), { branch: 'renovate/all-minor-patch' })
  assert.match(r.result.reason, /not Release Please's branch for main/)
  await assert.rejects(runDecide(fakeGitHub(), { sha: 'abc' }), /isn't a 40-character commit SHA/)
})

const runMerge = async (gh, extra = {}) => {
  const lines = []
  const result = await mergeRelease({ api: githubApi('app-token', gh.fetchImpl), repo: REPO, pr: 31, sha: HEAD, main: MAIN, title: TITLE, log: (l) => lines.push(l), ...extra })
  return { result, lines }
}

test('mergeRelease squash-merges pinned to the head SHA while main is unchanged', async () => {
  const gh = fakeGitHub()
  const { result } = await runMerge(gh)
  assert.equal(result.merged, true)
  assert.deepEqual(gh.merges, [{ path: `/repos/${REPO}/pulls/31/merge`, body: { merge_method: 'squash', sha: HEAD, commit_title: `${TITLE} (#31)` } }])
})

test('mergeRelease merges nothing once main has moved, warns on a refusal, and fails on 401 or 403', async () => {
  let gh = fakeGitHub({ mainNow: 'aa'.repeat(20) })
  let r = await runMerge(gh)
  assert.equal(r.result.merged, false)
  assert.match(r.lines[0], /^::warning::main moved from 4e1e254 to aaaaaaa/)
  assert.equal(gh.merges.length, 0)
  gh = fakeGitHub({ mergeStatus: 405 })
  r = await runMerge(gh)
  assert.equal(r.result.refused, true)
  assert.match(r.lines[0], /::warning::GitHub refused the merge of #31 \(405: Base branch policy/)
  await assert.rejects(runMerge(fakeGitHub({ mergeStatus: 403 })), /403 .*needs Contents and Pull requests write/)
  await assert.rejects(runMerge(fakeGitHub(), { repo: 'CoderizeHQ/platform' }), /never released this way/)
  await assert.rejects(runMerge(fakeGitHub(), { title: 'feat: something' }), /isn't a release PR's title/)
  await assert.rejects(runMerge(fakeGitHub(), { main: '' }), /isn't a 40-character commit SHA/)
})

// --- The workflow ---

const wf = readFileSync(new URL('../.github/workflows/merge-release.yml', import.meta.url), 'utf8')

test('merge-release.yml is a reusable workflow taking the merge App as two secrets, with no permissions by default', () => {
  assert.match(wf, /\non:\n  workflow_call:\n/)
  assert.match(wf, /\n    secrets:\n      MERGE_APP_CLIENT_ID:\n[^]*?required: true\n      MERGE_APP_KEY:\n[^]*?required: true\n/)
  assert.match(wf, /\npermissions: \{\}\n/)
  assert.match(wf, /\n    permissions:\n      contents: read\n      actions: read\n      pull-requests: read\n      checks: read\n      statuses: read\n    steps:\n/)
  assert.doesNotMatch(wf, /write-all|id-token|pull_request_target|\n    inputs:/)
})

test('merge-release.yml checks out only CoderizeHQ/actions at its own commit, never the PR', () => {
  const checkouts = [...wf.matchAll(/uses: actions\/checkout@[^\n]+\n((?: {8}.+\n)+)/g)].map((m) => m[1])
  assert.equal(checkouts.length, 1)
  assert.match(checkouts[0], /repository: CoderizeHQ\/actions\n/)
  assert.match(checkouts[0], /ref: \$\{\{ steps\.self\.outputs\.sha \}\}\n/)
  assert.match(checkouts[0], /persist-credentials: false\n/)
  assert.doesNotMatch(wf, /ref: \$\{\{ github\.event\.workflow_run/)
  assert.equal(wf.match(/\n        run: node actions\/scripts\/mergeRelease\.mjs\n/g).length, 2)
})

test('merge-release.yml decides on the run token, and mints the App token only for a yes, for the merge alone', () => {
  const step = (name) => new RegExp(`- name: ${name}\\n((?: {8}.+\\n)+)`).exec(wf)?.[1] ?? ''
  const decideStep = step('Decide')
  assert.match(decideStep, /MODE: decide\n/)
  assert.match(decideStep, /GH_TOKEN: \$\{\{ github\.token \}\}\n/)
  assert.doesNotMatch(decideStep, /secrets\.|steps\.app/)
  const app = /uses: actions\/create-github-app-token@[0-9a-f]{40} # v\d+\.\d+\.\d+\n((?: {8}.+\n)+)/.exec(wf)
  assert.ok(app, 'create-github-app-token is pinned by SHA')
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
  const mergeStep = step('Merge')
  assert.match(mergeStep, /if: steps\.decide\.outputs\.merge == 'true'\n/)
  assert.match(mergeStep, /MODE: merge\n/)
  assert.match(mergeStep, /GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \}\}\n/)
  assert.match(mergeStep, /HEAD_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \}\}\n/)
  assert.match(mergeStep, /MAIN_SHA: \$\{\{ steps\.decide\.outputs\.main \}\}\n/)
  assert.ok(wf.indexOf('- name: Decide') < wf.indexOf('create-github-app-token'))
  assert.ok(wf.indexOf('create-github-app-token') < wf.indexOf('- name: Merge'))
  assert.equal(wf.match(/steps\.app\.outputs\.token/g).length, 1)
  assert.equal(wf.split('\n').filter((l) => !l.startsWith('#') && l.includes('secrets.MERGE_APP_')).length, 2)
})

test("merge-release.yml runs only for a successful pull_request run of Release Please's main branch in this repo", () => {
  const guard = /\n    if: >-\n((?: {6}.+\n)+)/.exec(wf)[1]
  for (const part of [
    "github.event_name == 'workflow_run'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'pull_request'",
    "startsWith(github.event.workflow_run.head_branch, 'release-please--branches--main')",
    'github.event.workflow_run.head_repository.full_name == github.repository',
  ]) {
    assert.ok(guard.includes(part), part)
  }
  assert.match(wf, /group: merge-release-\$\{\{ github\.repository \}\}\n {6}cancel-in-progress: false\n/)
})

test('merge-release.yml pins every third-party action by SHA and splices nothing into a shell', () => {
  const uses = wf.match(/^ +(?:- )?uses: [^\n]+/gm)
  assert.equal(uses.length, 3)
  for (const u of uses) assert.match(u, /uses: [a-z-]+\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  const scripts = [...wf.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])
  assert.equal(scripts.length, 1)
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/)
  for (const line of wf.split('\n').filter((l) => /^\s+run: [^|]/.test(l))) assert.doesNotMatch(line, /\$\{\{/)
})
