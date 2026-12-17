// merge-release's two steps (W-3414, fleet policy): merge a site's or app's Release Please PR without a second approval
// from James when he already approved every change it ships and its CI is green. Today he approves each code PR, then
// approves again the release PR that ships it; with this, approving the code PR counts for its release.
//
// MODE=decide runs on the run's own read-only token, for the commit a CI run just passed on the release branch (the
// workflow_run event's head SHA and branch), and only says whether to merge (step outputs merge, pr, title, main). Only
// then does the workflow mint the merge App's token, and MODE=merge uses it for the one merge call. Neither reads
// anything but GitHub's API; neither touches the PR's code.
//
// decide() merges only when every one of these holds, and gives every reason it may not otherwise:
// 1. The repository is CoderizeHQ/<name>-web (a site) or CoderizeHQ/<name>-mono (an app). Never actions, platform or
//    any other repository.
// 2. The PR is the release App's (coderizehq-release[bot], by login and user ID), titled `chore(main): release X.Y.Z`,
//    labelled `autorelease: pending`, from Release Please's own branch for main (release-please--branches--main, or
//    with --components--<name>) in the same repository, into main, open and not a draft. Its one commit is the release
//    App's verified commit, built on a commit of main.
// 3. It changes only CHANGELOG.md (lines added, none removed), .release-please-manifest.json (one version, from the
//    last release's to X.Y.Z) and package.json files whose diff changes only the "version" line (release-check's
//    onlyVersionChanged), the root one to X.Y.Z. Every file is read from its patch; one GitHub won't show fails closed.
// 4. Every commit on main since the last release tag (v<the manifest's old version>, which must be the latest release
//    and the release App's) up to main's head now is one of:
//    - the squash merge of a PR into main whose last review by GilbertJames (by login and user ID) at its merged head
//      is APPROVED, with every check on that head passed; or
//    - the squash merge of Renovate's PR (coderizehq-renovate[bot]) that both of today's no-James paths already let
//      through: merge-renovate's classifier (a renovate/ branch, pnpm-lock.yaml alone, Renovate's verified commits, a
//      minor or patch update by title and update table) and the weekly dependency release's lockfile rules
//      (release-check/dependencyCheck.mjs lockfileChanges), with every check on its head passed.
//    Anything else refuses: a direct push, platform's sync of a workflow ("update .github/workflows/… from platform",
//    which holds the release for James by design), any other platform sync, a PR James didn't approve at its head
//    (a Renovate major included), a merge commit, or a commit the API can't tie to its PR.
// 5. On the release PR's head commit, every check main's rulesets require passed, from the App the ruleset names, and
//    no other check run or commit status is failing or still running. A ruleset that requires no check refuses.
// 6. No weekly release run (a release*.yml run on main from a schedule, a hand start or a repository_dispatch) since
//    the last release is still running or failed. A failed one is how a held release starts: platform's site-releases
//    reads the hold from its log and James approves it in the ledger, where platform's releaseApprovals merges this
//    same PR (squash, --match-head-commit). While a hold may exist, this leaves the PR to that path.
//
// The merge is a squash pinned to the decided head commit (the REST merge's `sha`). A squash lands on main as it is at
// the merge, not at the release branch's base, so the commits checked in 4 run to main's head at the decision, and the
// merge step reads main again first and merges nothing if it has moved (the next run of the PR's CI decides again).
// A "no" is a normal outcome (exit 0); so is a merge GitHub refuses (a 4xx other than 401 and 403), a warning, which
// leaves the PR for James as today. A 401 or 403 fails the run: the merge token lacks a permission.

import { PLATFORM_ID, RENOVATE_ID, directDependencies, lockfileChanges } from '../release-check/dependencyCheck.mjs'
import { JAMES_ID, RELEASE_BOT_ID, onlyVersionChanged } from '../release-check/releaseCheck.mjs'
import { output, runIfMain, summary } from './lib/report.mjs'
import { RENOVATE_LOGINS, githubApi, isNewer, latestStatuses, updateProblem } from './mergeRenovate.mjs'

export { githubApi }

export const OWNER = 'CoderizeHQ'
/** Repositories that are never released this way, whatever their name. */
export const NEVER = new Set(['actions', 'platform'])
/** James's GitHub login; his user ID is release-check's JAMES_ID. */
export const JAMES_LOGIN = 'GilbertJames'
/** The release App as the REST API (`[bot]`) and gh (`app/`) name it. */
export const RELEASE_LOGINS = new Set(['coderizehq-release[bot]', 'app/coderizehq-release'])
export const RELEASE_LABEL = 'autorelease: pending'
export const BASE = 'main'
/** GitHub Actions' App ID, which a ruleset's required check names as its integration_id. */
export const ACTIONS_APP_ID = 15368

const REPO_NAME = /^CoderizeHQ\/([a-z0-9][a-z0-9-]*-(?:web|mono))$/
const RELEASE_TITLE = /^chore\(main\): release (\d+\.\d+\.\d+)$/
const RELEASE_BRANCH = /^release-please--branches--main(?:--components--[A-Za-z0-9._-]+)?$/
const RELEASE_WORKFLOW = /^\.github\/workflows\/release(?:-[a-z0-9-]+)?\.yml$/
const WORKFLOW_SYNC = /^update \.github\/workflows\/\S+ from platform$/
/** Run events that make a release workflow's run on main a weekly dependency release (platform siteReleases.mjs). */
export const WEEKLY_EVENTS = ['schedule', 'workflow_dispatch', 'repository_dispatch']
const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
const MANIFEST_LINE = /^([+-])\s*"([^"]+)":\s*"(\d+\.\d+\.\d+)",?\s*$/
const SHA = /^[0-9a-f]{40}$/

const short = (sha) => String(sha ?? '').slice(0, 7)
const firstLine = (text) => String(text ?? '').split('\n')[0].slice(0, 120)
/** A diff's changed lines, without the file headers. */
const changedLines = (patch) => String(patch ?? '').split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l))

/**
 * Why the repository is not one whose release PRs may merge this way, or [] when it is.
 * @param {string} repo owner/name
 * @returns {string[]}
 */
export function repoProblems(repo) {
  const name = String(repo ?? '').split('/')[1] ?? ''
  if (NEVER.has(name)) return [`${repo} is never released this way`]
  if (!REPO_NAME.test(String(repo ?? ''))) return [`${repo || 'the repository'} is not a CoderizeHQ site (-web) or app (-mono) repository`]
  return []
}

/**
 * @typedef {{ name: string, status: string, patch?: string | null }} File
 * @typedef {{ number: number, state: string, draft: boolean, title: string, labels: string[],
 *   author: { login: string, id: number | null }, headRef: string, headSha: string, headRepo: string | null,
 *   baseRepo: string, baseRef: string, changedFiles: number, files: File[],
 *   commits: { sha: string, authorId: number | null, verified: boolean, parents: string[] }[] }} ReleasePr
 */

/**
 * Rule 2: why the PR is not Release Please's release PR for main, or [] when it is.
 * @param {ReleasePr} pr @param {string} repo
 * @returns {string[]}
 */
export function releasePrProblems(pr, repo) {
  const problems = []
  const login = pr.author?.login ?? ''
  if (!RELEASE_LOGINS.has(login) || pr.author?.id !== RELEASE_BOT_ID) problems.push(`it was not opened by the release App (author ${login || 'unknown'})`)
  if (!RELEASE_TITLE.test(pr.title ?? '')) problems.push(`its title "${pr.title}" is not "chore(main): release X.Y.Z"`)
  if (!pr.labels?.includes(RELEASE_LABEL)) problems.push(`it is not labelled "${RELEASE_LABEL}"`)
  if (!RELEASE_BRANCH.test(pr.headRef ?? '')) problems.push(`its branch ${pr.headRef || '(none)'} is not Release Please's branch for main`)
  if (!pr.headRepo || pr.headRepo !== repo || pr.baseRepo !== repo) problems.push(`it comes from another repository (${pr.headRepo ?? 'a deleted one'})`)
  if (pr.baseRef !== BASE) problems.push(`it targets ${pr.baseRef || 'no branch'}, not ${BASE}`)
  if (pr.state !== 'open') problems.push(`it is ${pr.state}, not open`)
  if (pr.draft) problems.push('it is a draft')
  const c = pr.commits ?? []
  if (c.length !== 1 || c[0].sha !== pr.headSha || c[0].authorId !== RELEASE_BOT_ID || !c[0].verified || c[0].parents?.length !== 1) {
    problems.push("its commits are not the release App's one verified commit at its head")
  }
  return problems
}

/**
 * Rule 3: whether the PR changes only the release files, and the version it moves from and to.
 * @param {ReleasePr} pr
 * @returns {{ problems: string[], from: string | null, to: string | null }}
 */
export function releaseFiles(pr) {
  const problems = []
  const to = RELEASE_TITLE.exec(pr.title ?? '')?.[1] ?? null
  let from = null
  const files = pr.files ?? []
  if (files.length === 0) problems.push('its files could not be listed')
  if (pr.changedFiles !== files.length) problems.push(`GitHub lists ${files.length} of its ${pr.changedFiles} changed files`)
  const names = files.map((f) => f.name)
  for (const name of ['CHANGELOG.md', '.release-please-manifest.json', 'package.json']) {
    if (!names.includes(name)) problems.push(`it doesn't change ${name}`)
  }
  for (const f of files) {
    if (f.status !== 'modified') {
      problems.push(`it ${f.status === 'renamed' ? 'renames' : f.status === 'removed' ? 'removes' : f.status === 'added' ? 'adds' : 'changes'} ${f.name}, where only a modified release file is expected`)
      continue
    }
    if (!f.patch) {
      problems.push(`GitHub shows no diff for ${f.name}, so it can't be checked`)
      continue
    }
    const lines = changedLines(f.patch)
    if (f.name === 'CHANGELOG.md') {
      if (lines.length === 0 || lines.some((l) => l.startsWith('-'))) problems.push('its CHANGELOG.md diff does more than add lines')
    } else if (f.name === '.release-please-manifest.json') {
      const m = lines.map((l) => MANIFEST_LINE.exec(l))
      const minus = m.filter((x) => x?.[1] === '-')
      const plus = m.filter((x) => x?.[1] === '+')
      if (m.some((x) => !x) || minus.length !== 1 || plus.length !== 1 || minus[0][2] !== plus[0][2]) {
        problems.push('its .release-please-manifest.json diff does more than move one version')
      } else {
        from = minus[0][3]
        if (to && plus[0][3] !== to) problems.push(`its manifest moves to ${plus[0][3]}, not the title's ${to}`)
        if (!isNewer(from, plus[0][3])) problems.push(`its manifest moves from ${from} to ${plus[0][3]}, which is not an upgrade`)
      }
    } else if (f.name === 'package.json' || f.name.endsWith('/package.json')) {
      if (!onlyVersionChanged(f.patch)) problems.push(`${f.name} changes more than its "version" line`)
      else if (f.name === 'package.json') {
        const added = lines.find((l) => l.startsWith('+'))
        const v = /"version":\s*"([^"]+)"/.exec(added ?? '')?.[1]
        if (to && v !== to) problems.push(`package.json's version becomes ${v ?? 'nothing'}, not the title's ${to}`)
      }
    } else {
      problems.push(`it changes ${f.name}, which is not a release file`)
    }
  }
  return { problems, from, to }
}

/**
 * Whether James's last review of a PR at `headSha` (comments aside) is an approval.
 * @param {{ userId: number | null, login: string, state: string, commitId: string }[]} reviews oldest first, as GitHub lists them
 * @param {string} headSha
 */
export function jamesApproved(reviews, headSha) {
  const his = (reviews ?? []).filter(
    (r) => r.userId === JAMES_ID && r.login === JAMES_LOGIN && r.commitId === headSha && r.state !== 'COMMENTED' && r.state !== 'PENDING',
  )
  return his.at(-1)?.state === 'APPROVED'
}

/**
 * @typedef {{ number: number, merged: boolean, mergeSha: string, baseRef: string, author: { login: string, id: number | null },
 *   headRef: string, headSha: string, title: string, body: string | null, files: File[],
 *   commits: { authorId: number | null, verified: boolean }[], checks: { name: string, status: string, conclusion: string | null }[],
 *   statusState: string, statusCount: number, reviews: Parameters<typeof jamesApproved>[0], direct: Set<string> | null }} MergedPr
 * @typedef {{ sha: string, parents: number, authorId: number | null, authorLogin: string, message: string,
 *   pr: MergedPr | null }} RangeCommit
 */

/** Why a merged Renovate PR is not one both no-James paths let through, or []. */
export function renovateProblems(pr) {
  const n = `#${pr.number}`
  const problems = []
  if (!RENOVATE_LOGINS.has(pr.author?.login ?? '') || pr.author?.id !== RENOVATE_ID) problems.push(`${n} is not Renovate's App's`)
  if (!String(pr.headRef ?? '').startsWith('renovate/')) problems.push(`${n} is not from a renovate/ branch`)
  if (!pr.commits?.length || !pr.commits.every((c) => c.authorId === RENOVATE_ID && c.verified)) {
    problems.push(`${n} has commits that are not Renovate's verified commits`)
  }
  const lock = pr.files?.length === 1 && pr.files[0].name === 'pnpm-lock.yaml' && pr.files[0].status === 'modified' ? pr.files[0] : null
  if (!lock) problems.push(`${n} changes ${pr.files?.map((f) => f.name).join(', ') || 'no files'}, not pnpm-lock.yaml alone`)
  const update = updateProblem(pr.title, pr.body)
  if (update) problems.push(`${n} (Renovate's, without James's approval): ${update}`)
  if (lock) for (const p of lockfileChanges(lock.patch, pr.direct ?? null).problems) problems.push(`${n}: ${p}`)
  return problems
}

/**
 * Rule 4 for one commit on main: why it may not ship without James's second approval, or [].
 * @param {RangeCommit} c
 * @returns {string[]}
 */
export function rangeCommitProblems(c) {
  const s = short(c.sha)
  if (!c.pr) {
    if (c.authorId === PLATFORM_ID && WORKFLOW_SYNC.test(firstLine(c.message))) {
      return [`${s} is platform's workflow sync ("${firstLine(c.message)}"), which leaves the release for James by design`]
    }
    return [`${s} is not the squash merge of a pull request (a direct push by ${c.authorLogin || 'an unknown author'}: "${firstLine(c.message)}")`]
  }
  const pr = c.pr
  const n = `#${pr.number}`
  const problems = []
  if (!pr.merged || pr.mergeSha !== c.sha) problems.push(`${s} is not the merge of ${n}`)
  if (c.parents !== 1) problems.push(`${s} is a merge commit, not ${n}'s squash`)
  if (pr.baseRef !== BASE) problems.push(`${n} was merged into ${pr.baseRef}, not ${BASE}`)
  if (!pr.checks?.length) problems.push(`${n} has no checks on its head ${short(pr.headSha)}`)
  for (const k of pr.checks ?? []) {
    if (k.status !== 'completed' || !OK_CONCLUSIONS.has(k.conclusion)) problems.push(`${n}: check ${k.name} is ${k.conclusion ?? k.status}`)
  }
  if (pr.statusCount > 0 && pr.statusState !== 'success') problems.push(`${n}: its commit status is ${pr.statusState}`)
  if (jamesApproved(pr.reviews, pr.headSha)) return problems
  if (pr.author?.id === RENOVATE_ID || RENOVATE_LOGINS.has(pr.author?.login ?? '')) return [...problems, ...renovateProblems(pr)]
  return [...problems, `${n} (by ${pr.author?.login || 'an unknown author'}) was not approved by ${JAMES_LOGIN} at its merged head ${short(pr.headSha)}`]
}

/**
 * @typedef {{ tag: string, sha: string, authorId: number | null, latestTag: string | null, publishedAt: string | null }} BaseRelease
 * @typedef {{ status: string | null, total: number, commits: RangeCommit[] }} Range compare(base...main)
 */

/**
 * Rule 4: the last release, and every commit on main since it.
 * @param {BaseRelease | null} base @param {Range | null} range @param {string | null} from the manifest's old version
 * @returns {string[]}
 */
export function rangeProblems(base, range, from) {
  if (!from) return ["the last release can't be read from the manifest, so the commits it ships can't be checked"]
  const tag = `v${from}`
  if (!base) return [`there is no release ${tag} to compare with`]
  const problems = []
  if (base.tag !== tag) problems.push(`the last release is ${base.tag}, not the manifest's ${tag}`)
  if (base.authorId !== RELEASE_BOT_ID) problems.push(`release ${base.tag} was not made by the release App`)
  if (base.latestTag !== base.tag) problems.push(`the latest release is ${base.latestTag ?? 'none'}, not ${base.tag}`)
  if (!range) return [...problems, `main could not be compared with ${tag}`]
  if (range.status !== 'ahead') return [...problems, `main is not ahead of ${tag} (GitHub says ${range.status ?? 'nothing'})`]
  if (range.commits.length === 0 || range.commits.length !== range.total) {
    return [...problems, `GitHub listed ${range.commits.length} of the ${range.total} commits since ${tag}`]
  }
  for (const c of range.commits) problems.push(...rangeCommitProblems(c))
  return problems
}

/**
 * @typedef {{ sha: string, required: { context: string, integrationId: number | null }[],
 *   runs: { name: string, status: string, conclusion: string | null, appId: number | null }[],
 *   statuses: { context: string, state: string }[] }} HeadChecks
 */

/**
 * Rule 5: why the release PR's head checks don't allow the merge, or [].
 * @param {string} headSha @param {HeadChecks} checks
 * @returns {string[]}
 */
export function checkProblems(headSha, checks) {
  if (checks?.sha !== headSha) return [`its checks were read for ${short(checks?.sha)}, not its head ${short(headSha)}`]
  const problems = []
  const required = checks.required ?? []
  if (required.length === 0) problems.push(`${BASE}'s rulesets require no status check, so "CI is green" can't be told`)
  const names = new Set(required.map((r) => r.context))
  for (const { context, integrationId } of required) {
    if (checks.statuses.some((s) => s.context === context)) problems.push(`required check ${context} is also a commit status`)
    const runs = checks.runs.filter((r) => r.name === context)
    if (runs.length === 0) problems.push(`required check ${context} hasn't reported on ${short(headSha)}`)
    const app = integrationId ?? ACTIONS_APP_ID
    for (const r of runs) {
      if (r.appId !== app) problems.push(`required check ${context} comes from App ${r.appId ?? 'none'}, not ${app}`)
      else if (r.status !== 'completed') problems.push(`required check ${context} is ${r.status}`)
      else if (r.conclusion !== 'success') problems.push(`required check ${context} is ${r.conclusion}`)
    }
  }
  for (const r of checks.runs) {
    if (names.has(r.name)) continue
    if (r.status !== 'completed') problems.push(`check ${r.name} is ${r.status}`)
    else if (!OK_CONCLUSIONS.has(r.conclusion)) problems.push(`check ${r.name} is ${r.conclusion}`)
  }
  for (const s of checks.statuses) if (!names.has(s.context) && s.state !== 'success') problems.push(`status ${s.context} is ${s.state}`)
  return problems
}

/**
 * Rule 6: a weekly release run since the last release that is running, or failed (a hold starts that way).
 * @param {{ path: string, event: string, status: string, conclusion: string | null, createdAt: string, url: string }[]} runs
 * @param {string | null} since the last release's publish time
 * @returns {string[]}
 */
export function holdProblems(runs, since) {
  if (!since) return ["the last release's time is unknown, so a held weekly release can't be ruled out"]
  const problems = []
  for (const r of runs ?? []) {
    if (!RELEASE_WORKFLOW.test(r.path ?? '') || !WEEKLY_EVENTS.includes(r.event) || Date.parse(r.createdAt) < Date.parse(since)) continue
    if (r.status !== 'completed') problems.push(`the weekly release run ${r.url} is still ${r.status}`)
    else if (r.conclusion === 'failure') {
      problems.push(`the weekly release run ${r.url} failed since the last release: it may be held for James in the ledger, whose approval merges this PR`)
    }
  }
  return problems
}

/**
 * @typedef {{ repo: string, pr: ReleasePr, main: { sha: string, hasHeadParent: boolean }, base: BaseRelease | null,
 *   range: Range | null, checks: HeadChecks, weeklyRuns: Parameters<typeof holdProblems>[0] }} Facts
 */

/**
 * Whether to merge a release PR now, and why (every reason it may not, joined).
 * @param {Facts} facts
 * @returns {{ merge: boolean, reason: string, reasons: string[] }}
 */
export function decide(facts) {
  const reasons = repoProblems(facts.repo)
  if (reasons.length > 0) return { merge: false, reason: reasons.join('; '), reasons }
  const { pr } = facts
  reasons.push(...releasePrProblems(pr, facts.repo))
  const files = releaseFiles(pr)
  reasons.push(...files.problems)
  if (!facts.main?.hasHeadParent) reasons.push(`its branch is not built on a commit of ${BASE}`)
  reasons.push(...rangeProblems(facts.base, facts.range, files.from))
  reasons.push(...checkProblems(pr.headSha, facts.checks))
  if (facts.base) reasons.push(...holdProblems(facts.weeklyRuns, facts.base.publishedAt))
  if (reasons.length > 0) return { merge: false, reason: reasons.join('; '), reasons }
  const n = facts.range.commits.length
  return {
    merge: true,
    reason: `release ${files.to}: James approved every change in it (${n} commit${n === 1 ? '' : 's'} since v${files.from} to ${short(facts.main.sha)}), and every required check passed on ${short(pr.headSha)}`,
    reasons,
  }
}

// --- Reading the facts from GitHub's API (read-only) ---

/** A file's text at a commit, or null (missing, or over the contents API's 1 MB, where it comes back empty). */
async function readText(api, repo, path, ref) {
  const f = await api.get(`/repos/${repo}/contents/${path}?ref=${ref}`).catch(() => null)
  return typeof f?.content === 'string' && f.content ? Buffer.from(f.content, 'base64').toString('utf8') : null
}

/** One commit on main and the PR it is the merge of, if any. */
async function readRangeCommit(api, repo, c) {
  const base = {
    sha: c.sha,
    parents: c.parents?.length ?? 0,
    authorId: c.author?.id ?? null,
    authorLogin: c.author?.login ?? '',
    message: c.commit?.message ?? '',
  }
  const pulls = (await api.get(`/repos/${repo}/commits/${c.sha}/pulls`)) ?? []
  const p = pulls.find((x) => x.merge_commit_sha === c.sha)
  if (!p) return { ...base, pr: null }
  const [files, commits, reviews, runs, status] = await Promise.all([
    api.all(`/repos/${repo}/pulls/${p.number}/files`),
    api.all(`/repos/${repo}/pulls/${p.number}/commits`),
    api.all(`/repos/${repo}/pulls/${p.number}/reviews`),
    api.all(`/repos/${repo}/commits/${p.head.sha}/check-runs`, (page) => page?.check_runs ?? []),
    api.get(`/repos/${repo}/commits/${p.head.sha}/status`),
  ])
  const renovate = p.user?.id === RENOVATE_ID
  // The direct dependencies from the lockfile at the merge, as the weekly release reads them; unreadable leaves every
  // package direct (stricter).
  const direct = renovate && files.some((f) => f.filename === 'pnpm-lock.yaml') ? directDependencies(await readText(api, repo, 'pnpm-lock.yaml', c.sha)) : null
  return {
    ...base,
    pr: {
      number: p.number,
      merged: Boolean(p.merged_at),
      mergeSha: p.merge_commit_sha,
      baseRef: p.base?.ref ?? '',
      author: { login: p.user?.login ?? '', id: p.user?.id ?? null },
      headRef: p.head?.ref ?? '',
      headSha: p.head?.sha ?? '',
      title: p.title ?? '',
      body: p.body ?? null,
      files: files.map((f) => ({ name: f.filename, status: f.status, patch: f.patch ?? null })),
      commits: commits.map((x) => ({ authorId: x.author?.id ?? null, verified: Boolean(x.commit?.verification?.verified) })),
      checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null })),
      statusState: status?.state ?? 'pending',
      statusCount: status?.total_count ?? 0,
      reviews: reviews.map((r) => ({ userId: r.user?.id ?? null, login: r.user?.login ?? '', state: r.state, commitId: r.commit_id })),
      direct,
    },
  }
}

/**
 * Reads everything decide() needs for release PR `number`, through the run's read-only token.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, number: number, mainSha?: string }} opts `mainSha` stands in
 *   for main's head (a dry run of a merged PR passes its merge's parent)
 * @returns {Promise<Facts>}
 */
export async function readFacts({ api, repo, number, mainSha }) {
  const raw = await api.get(`/repos/${repo}/pulls/${number}`)
  if (!raw) throw new Error(`#${number} could not be read`)
  const [files, commits] = await Promise.all([api.all(`/repos/${repo}/pulls/${number}/files`), api.all(`/repos/${repo}/pulls/${number}/commits`)])
  /** @type {ReleasePr} */
  const pr = {
    number: raw.number,
    state: raw.merged_at ? 'merged' : raw.state,
    draft: Boolean(raw.draft),
    title: raw.title ?? '',
    labels: (raw.labels ?? []).map((l) => l.name),
    author: { login: raw.user?.login ?? '', id: raw.user?.id ?? null },
    headRef: raw.head?.ref ?? '',
    headSha: raw.head?.sha ?? '',
    headRepo: raw.head?.repo?.full_name ?? null,
    baseRepo: raw.base?.repo?.full_name ?? '',
    baseRef: raw.base?.ref ?? '',
    changedFiles: raw.changed_files ?? -1,
    files: files.map((f) => ({ name: f.filename, status: f.status, patch: f.patch ?? null })),
    commits: commits.map((c) => ({
      sha: c.sha,
      authorId: c.author?.id ?? null,
      verified: Boolean(c.commit?.verification?.verified),
      parents: (c.parents ?? []).map((p) => p.sha),
    })),
  }
  const main = mainSha ?? (await api.get(`/repos/${repo}/branches/${BASE}`))?.commit?.sha
  if (!SHA.test(main ?? '')) throw new Error(`${BASE}'s head could not be read`)
  const headParent = pr.commits.length === 1 ? pr.commits[0].parents[0] : null
  const onMain = headParent ? await api.get(`/repos/${repo}/compare/${headParent}...${main}?per_page=1`) : null
  const facts = {
    repo,
    pr,
    main: { sha: main, hasHeadParent: ['identical', 'ahead'].includes(onMain?.status) },
    base: null,
    range: null,
    checks: { sha: pr.headSha, required: [], runs: [], statuses: [] },
    weeklyRuns: [],
  }

  const [rules, runs, statuses] = await Promise.all([
    api.get(`/repos/${repo}/rules/branches/${BASE}`),
    api.all(`/repos/${repo}/commits/${pr.headSha}/check-runs`, (p) => p?.check_runs ?? []),
    api.all(`/repos/${repo}/commits/${pr.headSha}/statuses`),
  ])
  facts.checks.required = (rules ?? [])
    .filter((r) => r.type === 'required_status_checks')
    .flatMap((r) => r.parameters?.required_status_checks ?? [])
    .map((c) => ({ context: c.context, integrationId: c.integration_id ?? null }))
  facts.checks.runs = runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, appId: r.app?.id ?? null }))
  facts.checks.statuses = latestStatuses(statuses).map(({ context, state }) => ({ context, state }))

  const { from } = releaseFiles(pr)
  if (!from) return facts
  const tag = `v${from}`
  const [release, latest, tagged] = await Promise.all([
    api.get(`/repos/${repo}/releases/tags/${tag}`),
    api.get(`/repos/${repo}/releases/latest`),
    api.get(`/repos/${repo}/commits/${tag}`),
  ])
  if (!release || !tagged) return facts
  facts.base = {
    tag: release.tag_name,
    sha: tagged.sha,
    authorId: release.author?.id ?? null,
    latestTag: latest?.tag_name ?? null,
    publishedAt: release.published_at ?? release.created_at ?? null,
  }
  const first = await api.get(`/repos/${repo}/compare/${tagged.sha}...${main}?per_page=1`)
  facts.range = { status: first?.status ?? null, total: first?.total_commits ?? 0, commits: [] }
  if (first?.status === 'ahead') {
    const listed = await api.all(`/repos/${repo}/compare/${tagged.sha}...${main}`, (p) => p?.commits ?? [])
    for (const c of listed) facts.range.commits.push(await readRangeCommit(api, repo, c))
  }
  if (facts.base.publishedAt) {
    const since = encodeURIComponent(`>=${facts.base.publishedAt}`)
    const seen = new Map()
    for (const event of WEEKLY_EVENTS) {
      const list = await api.all(`/repos/${repo}/actions/runs?branch=${BASE}&event=${event}&created=${since}`, (p) => p?.workflow_runs ?? [])
      for (const r of list) {
        seen.set(r.id, { path: r.path ?? '', event: r.event, status: r.status, conclusion: r.conclusion ?? null, createdAt: r.created_at, url: r.html_url })
      }
    }
    facts.weeklyRuns = [...seen.values()]
  }
  return facts
}

/** Throws unless `repo` is owner/name and `sha` a full commit SHA. */
function checkTarget(repo, sha) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')) throw new Error(`${repo || 'the repository'} isn't owner/name`)
  if (!SHA.test(sha ?? '')) throw new Error(`${sha || 'the head SHA'} isn't a 40-character commit SHA`)
}

/**
 * Finds the open release PR whose head is `sha` on `branch` and decides whether to merge it. Never merges: it runs on
 * a read-only token, and the workflow mints the merge App's token only when this says yes.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, sha: string, branch: string, log?: (line: string) => void }} opts
 * @returns {Promise<{ merge: boolean, pr: number | null, title?: string, main?: string, reason: string }>}
 */
export async function decideRelease({ api, repo, sha, branch, log = console.log }) {
  checkTarget(repo, sha)
  const no = (reason, pr = null) => {
    log(`Not merging${pr ? ` #${pr}` : ''}: ${reason}`)
    return { merge: false, pr, reason }
  }
  const repoReasons = repoProblems(repo)
  if (repoReasons.length > 0) return no(repoReasons.join('; '))
  if (!RELEASE_BRANCH.test(branch ?? '')) return no(`${branch || 'the branch'} is not Release Please's branch for ${BASE}`)

  const pulls = (await api.get(`/repos/${repo}/commits/${sha}/pulls`)) ?? []
  const open = pulls.filter((p) => p.state === 'open' && p.head?.ref === branch && p.head?.repo?.full_name === repo)
  if (open.length !== 1) return no(`${open.length === 0 ? 'no' : 'more than one'} open PR from ${branch} in ${repo} has ${short(sha)}`)
  const number = open[0].number

  const facts = await readFacts({ api, repo, number })
  if (facts.pr.headSha !== sha) return no(`its head is now ${short(facts.pr.headSha)}, not the ${short(sha)} CI passed`, number)
  const verdict = decide(facts)
  if (!verdict.merge) return no(verdict.reason, number)
  log(`Merge #${number} at ${short(sha)} onto ${BASE} ${short(facts.main.sha)}: ${verdict.reason}`)
  return { merge: true, pr: number, title: facts.pr.title, main: facts.main.sha, reason: verdict.reason }
}

/**
 * Squash-merges release PR `pr` pinned to `sha`, as the merge App, only while main's head is still `main`, the commit
 * decideRelease checked up to. A merge GitHub refuses (a 4xx) is a warning; a 401 or 403, or a server error, throws.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, pr: number, sha: string, main: string, title: string,
 *   log?: (line: string) => void }} opts
 * @returns {Promise<{ merged: boolean, pr: number, reason: string, refused?: boolean }>}
 */
export async function mergeRelease({ api, repo, pr, sha, main, title, log = console.log }) {
  checkTarget(repo, sha)
  if (!SHA.test(main ?? '')) throw new Error(`${main || "main's decided head"} isn't a 40-character commit SHA`)
  if (!Number.isInteger(pr) || pr <= 0) throw new Error(`${pr} isn't a PR number`)
  if (repoProblems(repo).length > 0) throw new Error(repoProblems(repo).join('; '))
  const t = String(title ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (!RELEASE_TITLE.test(t)) throw new Error(`"${t}" isn't a release PR's title`)
  const now = (await api.get(`/repos/${repo}/branches/${BASE}`))?.commit?.sha
  if (now !== main) {
    const why = `${BASE} moved from ${short(main)} to ${short(now)} after the decision; the next CI run on the release PR decides again`
    log(`::warning::${why}`)
    return { merged: false, pr, reason: why, refused: true }
  }
  const res = await api.merge(repo, pr, sha, t)
  if (res.status >= 200 && res.status < 300 && res.body?.merged !== false) {
    log(`Merged #${pr} at ${short(sha)} (${res.body?.sha ?? 'squash'})`)
    return { merged: true, pr, reason: `squash-merged at ${short(sha)}` }
  }
  const msg = res.body?.message ? ` ${res.body.message}` : ''
  if (res.status === 401 || res.status === 403) {
    throw new Error(`merging #${pr}: ${res.status}${msg} (the merge token needs Contents and Pull requests write)`)
  }
  if (res.status >= 400 && res.status < 500) {
    const why = `GitHub refused the merge of #${pr} (${res.status}${msg ? `:${msg}` : ''}); it waits for James as before`
    log(`::warning::${why}`)
    return { merged: false, pr, reason: why, refused: true }
  }
  throw new Error(`merging #${pr}: ${res.status}${msg}`)
}

runIfMain(import.meta.url, async () => {
  const { MODE: mode, GH_TOKEN: token, REPO: repo, HEAD_SHA: sha, HEAD_BRANCH: branch } = process.env
  if (!token) throw new Error('GH_TOKEN is not set')
  const api = githubApi(token)
  if (mode === 'decide') {
    const result = await decideRelease({ api, repo, sha, branch })
    output('merge', String(result.merge))
    output('pr', result.merge ? String(result.pr) : '')
    output('title', result.merge ? result.title.replace(/[\r\n]+/g, ' ') : '')
    output('main', result.merge ? result.main : '')
    summary(result.merge ? `Merging #${result.pr}: ${result.reason}` : `${result.pr ? `#${result.pr}` : 'No PR'} not merged: ${result.reason}`)
  } else if (mode === 'merge') {
    const result = await mergeRelease({ api, repo, pr: Number(process.env.PR), sha, main: process.env.MAIN_SHA, title: process.env.TITLE })
    summary(result.merged ? `Merged #${result.pr}: ${result.reason}` : `#${result.pr} not merged: ${result.reason}`)
  } else {
    throw new Error(`MODE is ${mode || 'not set'}, not decide or merge`)
  }
})
