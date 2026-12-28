// merge-renovate's two steps (W-3413, fleet policy): merge a site's Renovate PR for a minor or patch update as soon as
// its CI has passed, instead of waiting for Renovate's next run to merge it. MODE=decide runs on the run's own read-only
// token, on the commit a site-checks run just passed (the workflow_run event's head SHA and branch), and only says
// whether to merge (step outputs merge, pr, title). Only then does the workflow mint the merge App's token, and
// MODE=merge uses it for the one merge call. Neither reads anything but GitHub's API; neither touches the PR's code.
//
// decide() merges only when every one of these holds, and says why not otherwise:
// - the PR was opened by Renovate's App (coderizehq-renovate[bot], checked by login and, where the API gives it, user ID)
//   from a renovate/ branch in the same repository (no fork), into main, and is open and not a draft;
// - it changes exactly one file, pnpm-lock.yaml, and every commit on it is Renovate's own verified commit (a push by
//   anyone else onto Renovate's branch takes it out of this path, as it takes it out of Renovate's own automerge);
// - its title and body say a minor or patch update: a title "update [dependency] X to vA.B.C" or "update all non-major
//   dependencies", and an update table whose every Change is `a.b.c` → `x.y.z`, strictly newer and within the same
//   major (and, for 0.x, the same minor, as release-check's isMinorOrPatch reads it). Anything it can't read that way (a
//   major, a downgrade, a range, a digest, a truncated body) is left for Renovate and James;
// - or it is Renovate's weekly lock file maintenance (James, 12-28, W-3495): the exact title "lock file maintenance",
//   from the branch renovate/lock-file-maintenance, with Renovate's one-row table "lockFileMaintenance | All locks
//   refreshed". It still changes pnpm-lock.yaml alone, so every version stays inside package.json's ranges;
// - on the PR's current head commit, the `sites` ruleset's checks (ci / ci-site, axe / axe) and any the caller adds
//   succeeded as GitHub Actions check runs, renovate/stability-days' latest status is a success that Renovate's App set,
//   and no other check or status is failing or still running. A same-named status, a run from another App or with no
//   App, or a check run named like Renovate's status stands in for none of them. Lock file maintenance is the one
//   exception to the stability status: Renovate never clears it there (it sat pending from 12-05 on sandystreets-app
//   #76, which is why platform's app.json turns it off for app repos), so its state is ignored. The release-age wait
//   comes from pnpm instead: Renovate rebuilds the lockfile with the repo's own pnpm, whose minimumReleaseAge (24 hours
//   by default, longer where pnpm-workspace.yaml sets it) never picks a version younger than that.
// The merge is a squash pinned to the decided head commit (the REST merge's `sha`), so a push after the decision makes GitHub
// refuse it. A "no" is a normal outcome (exit 0). So is a merge GitHub refuses (a 4xx, e.g. 405 until the merge App is a
// bypass actor on the `sites` ruleset): a warning, and Renovate's next run merges the PR as before. A 401 or 403 is not:
// the merge token lacks a permission (it needs Contents and Pull requests write), so the run fails where James sees it.

import { RENOVATE_ID, isMinorOrPatch } from '../release-check/dependencyCheck.mjs'
import { output, runIfMain, summary } from './lib/report.mjs'

/** Renovate's App as the REST API (`[bot]`) and gh (`app/`) name it. */
export const RENOVATE_LOGINS = new Set(['coderizehq-renovate[bot]', 'app/coderizehq-renovate'])

/** Renovate's own status: the update's release is older than minimumReleaseAge. Always required. */
export const STABILITY = 'renovate/stability-days'

/** What the `sites` ruleset requires of every site PR (site-checks.yml). Always required; a caller may only add. */
export const DEFAULT_REQUIRED = ['ci / ci-site', 'axe / axe']

/** The base branch a merged PR must target, whatever the repository's default branch is. */
export const BASE = 'main'

/** GitHub Actions' App, which runs the required checks. */
const ACTIONS_APP = 'github-actions'

const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
const SEMVER = /^\d+\.\d+\.\d+$/
const SHA = /^[0-9a-f]{40}$/

const short = (sha) => String(sha ?? '').slice(0, 7)

/**
 * The GitHub Actions checks a PR's head must have passed: the `sites` ruleset's two, plus the workflow's `extra-checks`
 * input (comma-separated, blanks dropped). The input can only add: it never removes a ruleset check. Renovate's
 * stability status is required separately, as a status (checkProblems), so it is never one of these.
 * @param {string | undefined} text
 * @returns {string[]}
 */
export function requiredChecks(text) {
  const extra = String(text ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== STABILITY)
  return [...new Set([...DEFAULT_REQUIRED, ...extra])]
}

/** Whether plain version `to` (a.b.c) is strictly newer than `from`. */
export function isNewer(from, to) {
  const a = String(from).split('.').map(Number)
  const b = String(to).split('.').map(Number)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] > a[i]
  return false
}

// Renovate's titles (base.json: semantic commits, type chore). A major names only the new major ("to v3") or says
// "(major)"; a single minor or patch names the full version; the grouped minor/patch PR is "all non-major dependencies".
const TITLE_PREFIX = /^chore\(deps\): update /
const TITLE_SUFFIX = /(?: \[security\])?$/
const TITLE_GROUP = new RegExp(`${TITLE_PREFIX.source}all non-major dependencies${TITLE_SUFFIX.source}`)
const TITLE_MAJOR = new RegExp(`${TITLE_PREFIX.source}(?:dependency )?(.+?) to v\\d+${TITLE_SUFFIX.source}`)
const TITLE_VERSION = new RegExp(`${TITLE_PREFIX.source}(?:dependency )?(.+?) to v(\\d+\\.\\d+\\.\\d+)${TITLE_SUFFIX.source}`)
// Lock file maintenance (base.json lockFileMaintenance): one title, one branch, one table row.
const TITLE_LOCKFILE = /^chore\(deps\): lock file maintenance$/
export const LOCKFILE_BRANCH = 'renovate/lock-file-maintenance'
const LOCKFILE_ROW = /^\|\s*lockFileMaintenance\s*\|\s*All locks refreshed\s*\|\s*$/

/**
 * What a Renovate PR title says: a major, the minor/patch group, one update to a full version, lock file maintenance,
 * or null when it can't be read as any of those.
 * @param {string | undefined} title
 * @returns {{ kind: 'major' } | { kind: 'group' } | { kind: 'lockfile' } | { kind: 'single', name: string, version: string } | null}
 */
export function titleKind(title) {
  const t = String(title ?? '')
  if (TITLE_LOCKFILE.test(t)) return { kind: 'lockfile' }
  if (/\(major\)/i.test(t)) return { kind: 'major' }
  if (TITLE_GROUP.test(t)) return { kind: 'group' }
  if (TITLE_MAJOR.test(t)) return { kind: 'major' }
  const m = TITLE_VERSION.exec(t)
  return m ? { kind: 'single', name: m[1], version: m[2] } : null
}

// A table row's cells, without the leading and trailing pipes. Renovate's cells hold links and badges, never a pipe.
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
// A header cell's text: "[Age](https://…)" → "Age".
const headerText = (cell) => cell.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()
// A Change cell: [`3.10.2` → `3.10.3`](https://renovatebot.com/diffs/…), or the older "->".
const CHANGE = /`([^`]+)`\s*(?:→|->)\s*`([^`]+)`/
// The package's name: the first link's text, or the cell's own text.
const packageName = (cell) => (/\[([^\]]+)\]/.exec(cell)?.[1] ?? cell).replace(/`/g, '').trim()

/**
 * The updates in a Renovate PR body's table (Package | Change | …), or why they can't be read.
 * @param {string | undefined} body
 * @returns {{ rows: { name: string, from: string, to: string, type: string | null }[] } | { problem: string }}
 */
export function bodyUpdates(body) {
  if (!body) return { problem: 'its body is empty' }
  if (/PR body was truncated/i.test(body)) return { problem: 'its body was truncated, so not every update can be read' }
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex((l) => {
    if (!l.trim().startsWith('|')) return false
    const head = cells(l).map(headerText)
    return head.includes('Package') && head.includes('Change')
  })
  if (start === -1) return { problem: 'its body has no update table (Package | Change)' }
  const head = cells(lines[start]).map(headerText)
  const col = { name: head.indexOf('Package'), change: head.indexOf('Change'), update: head.indexOf('Update') }
  if (!/^\|?\s*:?-{3,}/.test(lines[start + 1] ?? '')) return { problem: 'its update table has no header separator' }
  const rows = []
  for (let i = start + 2; i < lines.length && lines[i].trim().startsWith('|'); i++) {
    const row = cells(lines[i])
    const name = packageName(row[col.name] ?? '')
    const change = CHANGE.exec(row[col.change] ?? '')
    if (!change) return { problem: `its update table's Change for ${name || 'a row'} isn't "from → to"` }
    rows.push({ name, from: change[1].trim(), to: change[2].trim(), type: col.update === -1 ? null : (row[col.update] ?? '').trim().toLowerCase() })
  }
  if (rows.length === 0) return { problem: 'its update table has no rows' }
  return { rows }
}

/**
 * Why a PR's title and body don't make it a minor or patch update, or null when they do. Fails closed: anything that
 * can't be read as minor or patch is a problem.
 * @param {string | undefined} title @param {string | undefined} body
 * @returns {string | null}
 */
export function updateProblem(title, body) {
  const t = titleKind(title)
  if (!t) return `its title "${title}" isn't one Renovate gives a minor or patch update`
  if (t.kind === 'major') return `it is a major update (title "${title}")`
  if (t.kind === 'lockfile') return lockfileProblem(body)
  const parsed = bodyUpdates(body)
  if ('problem' in parsed) return `its update can't be classified: ${parsed.problem}`
  for (const r of parsed.rows) {
    if (r.type && r.type !== 'minor' && r.type !== 'patch') return `${r.name} is a ${r.type} update`
    if (!SEMVER.test(r.from) || !SEMVER.test(r.to)) return `${r.name} ${r.from} → ${r.to} isn't between two plain versions`
    if (r.from.split('.')[0] !== r.to.split('.')[0]) return `${r.name} ${r.from} → ${r.to} is a major update`
    if (!isNewer(r.from, r.to)) return `${r.name} ${r.from} → ${r.to} is not an upgrade`
    if (!isMinorOrPatch(r.from, r.to)) return `${r.name} ${r.from} → ${r.to} is not a minor or patch update`
  }
  if (t.kind === 'single' && !parsed.rows.every((r) => r.to === t.version)) {
    return `its title names v${t.version}, but its update table doesn't move every row to it`
  }
  return null
}

/**
 * Why a lock file maintenance PR's body isn't Renovate's, or null when it is: an update table (Update | Change) whose
 * only row is "lockFileMaintenance | All locks refreshed". Fails closed, like updateProblem.
 * @param {string | undefined} body
 * @returns {string | null}
 */
export function lockfileProblem(body) {
  if (!body) return "its update can't be classified: its body is empty"
  if (/PR body was truncated/i.test(body)) return "its update can't be classified: its body was truncated"
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex((l) => l.trim().startsWith('|') && cells(l).map(headerText).join('|') === 'Update|Change')
  if (start === -1) return 'its body has no lock file maintenance table (Update | Change)'
  if (!/^\|?\s*:?-{3,}/.test(lines[start + 1] ?? '')) return 'its update table has no header separator'
  const rows = []
  for (let i = start + 2; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(lines[i])
  if (rows.length !== 1 || !LOCKFILE_ROW.test(rows[0])) {
    return 'its update table isn\'t Renovate\'s one lock file maintenance row ("lockFileMaintenance | All locks refreshed")'
  }
  return null
}

/**
 * @typedef {{ name: string, status: string, conclusion: string | null, app?: string | null }} CheckRun the app is its App's slug
 * @typedef {{ context: string, state: string, creatorId?: number | null }} Status the latest status of each context
 * @typedef {{ sha: string, runs: CheckRun[], statuses: Status[] }} Checks the check runs and statuses read for `sha`
 */

/**
 * The latest status of each context, from GitHub's list of a commit's statuses (newest first).
 * @param {{ context: string, state: string, creator?: { id?: number } | null }[]} list
 * @returns {Status[]}
 */
export function latestStatuses(list) {
  const seen = new Map()
  for (const s of list ?? []) {
    if (!seen.has(s.context)) seen.set(s.context, { context: s.context, state: s.state, creatorId: s.creator?.id ?? null })
  }
  return [...seen.values()]
}

/**
 * Why a head commit's checks don't allow the merge, or [] when they do.
 * @param {string} headSha the PR's current head
 * @param {Checks} checks
 * @param {string[]} required GitHub Actions checks to require; the `sites` ruleset's two are always added
 * @param {{ stability?: boolean }} [options] stability: false skips Renovate's stability status (lock file maintenance
 *   only, where Renovate never clears it); every other rule holds
 * @returns {string[]}
 */
export function checkProblems(headSha, checks, required, { stability: needStability = true } = {}) {
  if (checks?.sha !== headSha) return [`its checks were read for ${short(checks?.sha)}, not its head ${short(headSha)}`]
  const problems = []
  const names = [...new Set([...DEFAULT_REQUIRED, ...required])].filter((n) => n !== STABILITY)
  for (const name of names) {
    // The ruleset's checks are GitHub Actions jobs: a same-named status, or a run from another App or none, proves nothing.
    if (checks.statuses.some((s) => s.context === name)) problems.push(`required check ${name} is also a commit status, not only a GitHub Actions run`)
    const runs = checks.runs.filter((r) => r.name === name)
    if (runs.length === 0) {
      problems.push(`required check ${name} hasn't reported on ${short(headSha)}`)
      continue
    }
    for (const r of runs) {
      if (r.app !== ACTIONS_APP) problems.push(`required check ${name} comes from ${r.app ?? 'no App'}, not GitHub Actions`)
      else if (r.status !== 'completed') problems.push(`required check ${name} is ${r.status}`)
      else if (r.conclusion !== 'success') problems.push(`required check ${name} is ${r.conclusion}`)
    }
  }
  // Renovate's own status, set by Renovate's App: a check run of that name, or a status anyone else set, is not it.
  if (checks.runs.some((r) => r.name === STABILITY)) problems.push(`${STABILITY} is a check run, not only Renovate's status`)
  const stability = needStability ? checks.statuses.filter((s) => s.context === STABILITY) : []
  if (needStability && stability.length === 0) problems.push(`required status ${STABILITY} hasn't reported on ${short(headSha)}`)
  for (const s of stability) {
    if (s.creatorId !== RENOVATE_ID) problems.push(`required status ${STABILITY} was set by ${s.creatorId ?? 'an unknown creator'}, not Renovate's App`)
    else if (s.state !== 'success') problems.push(`required status ${STABILITY} is ${s.state}`)
  }
  for (const r of checks.runs) {
    if (names.includes(r.name) || r.name === STABILITY) continue
    if (r.status !== 'completed') problems.push(`check ${r.name} is ${r.status}`)
    else if (!OK_CONCLUSIONS.has(r.conclusion)) problems.push(`check ${r.name} is ${r.conclusion}`)
  }
  for (const s of checks.statuses) {
    if (!names.includes(s.context) && s.context !== STABILITY && s.state !== 'success') problems.push(`status ${s.context} is ${s.state}`)
  }
  return problems
}

/**
 * @typedef {{ number: number, state: string, draft: boolean, title: string, body: string | null,
 *   author: { login: string, id?: number | null }, headRef: string, headSha: string, headRepo: string | null,
 *   baseRepo: string, baseRef: string, files: string[],
 *   commits: { authorId: number | null, verified: boolean }[] }} Pr
 */

/**
 * Whether to merge a Renovate PR now, and why (every reason it may not, joined).
 * @param {Pr} pr @param {Checks} checks @param {string[]} required
 * @returns {{ merge: boolean, reason: string, reasons: string[] }}
 */
export function decide(pr, checks, required) {
  const reasons = []
  const login = pr.author?.login ?? ''
  if (!RENOVATE_LOGINS.has(login) || (pr.author.id != null && pr.author.id !== RENOVATE_ID)) {
    reasons.push(`it was not opened by Renovate's App (author ${login || 'unknown'})`)
  }
  if (pr.state !== 'open') reasons.push(`it is ${pr.state}, not open`)
  if (pr.draft) reasons.push('it is a draft')
  if (!String(pr.headRef ?? '').startsWith('renovate/')) reasons.push(`its branch ${pr.headRef} is not a renovate/ branch`)
  if (!pr.headRepo || pr.headRepo !== pr.baseRepo) reasons.push(`it comes from another repository (${pr.headRepo ?? 'a deleted one'})`)
  if (pr.baseRef !== BASE) reasons.push(`it targets ${pr.baseRef || 'no branch'}, not ${BASE}`)
  if (pr.files.length !== 1 || pr.files[0] !== 'pnpm-lock.yaml') {
    reasons.push(`it changes ${pr.files.join(', ') || 'no files'}, not pnpm-lock.yaml alone`)
  }
  if (pr.commits.length === 0 || !pr.commits.every((c) => c.authorId === RENOVATE_ID && c.verified)) {
    reasons.push("it has commits that are not Renovate's verified commits")
  }
  const lockfile = titleKind(pr.title)?.kind === 'lockfile'
  if (lockfile && pr.headRef !== LOCKFILE_BRANCH) reasons.push(`its lock file maintenance title is on ${pr.headRef}, not ${LOCKFILE_BRANCH}`)
  const update = updateProblem(pr.title, pr.body)
  if (update) reasons.push(update)
  reasons.push(...checkProblems(pr.headSha, checks, required, { stability: !lockfile }))
  if (reasons.length > 0) return { merge: false, reason: reasons.join('; '), reasons }
  const what = lockfile ? 'lock file maintenance' : 'a minor or patch update'
  return { merge: true, reason: `${what}, lockfile only, every required check passed on ${short(pr.headSha)}`, reasons }
}

/**
 * A small GitHub REST client on an injected fetch (tests pass a fake).
 * @param {string} token @param {typeof fetch} [fetchImpl]
 */
export function githubApi(token, fetchImpl = fetch) {
  const request = async (method, path, body) => {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, body: json }
  }
  const get = async (path) => {
    const { status, body } = await request('GET', path)
    if (status === 404) return null
    if (status < 200 || status >= 300) throw new Error(`GET ${path.split('?')[0]}: ${status}`)
    return body
  }
  return {
    get,
    /** Every item of a paged list; `pick` takes the items out of a page that wraps them. */
    async all(path, pick = (p) => p ?? []) {
      const items = []
      const sep = path.includes('?') ? '&' : '?'
      for (let page = 1; page <= 30; page++) {
        const batch = pick(await get(`${path}${sep}per_page=100&page=${page}`)) ?? []
        items.push(...batch)
        if (batch.length < 100) return items
      }
      throw new Error(`more than 3000 items at ${path.split('?')[0]}`)
    },
    /** Squash-merges PR `number` only if its head is still `sha`. Returns GitHub's status and body, never throws on 4xx. */
    merge: (repo, number, sha, title) =>
      request('PUT', `/repos/${repo}/pulls/${number}/merge`, { merge_method: 'squash', sha, commit_title: `${title} (#${number})` }),
  }
}

/** The PR's facts for decide(), from the REST API's PR, files and commits. */
export function prFacts(raw, files, commits) {
  return {
    number: raw.number,
    state: raw.state,
    draft: Boolean(raw.draft),
    title: raw.title ?? '',
    body: raw.body ?? null,
    author: { login: raw.user?.login ?? '', id: raw.user?.id ?? null },
    headRef: raw.head?.ref ?? '',
    headSha: raw.head?.sha ?? '',
    headRepo: raw.head?.repo?.full_name ?? null,
    baseRepo: raw.base?.repo?.full_name ?? '',
    baseRef: raw.base?.ref ?? '',
    files: files.map((f) => f.filename),
    commits: commits.map((c) => ({ authorId: c.author?.id ?? null, verified: Boolean(c.commit?.verification?.verified) })),
  }
}

/**
 * Finds the open PR whose head is `sha` on `branch` and decides whether to merge it. Never merges: it runs on a
 * read-only token, and the workflow mints the merge App's token only when this says yes.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, sha: string, branch: string, required: string[],
 *   log?: (line: string) => void }} opts
 * @returns {Promise<{ merge: boolean, pr: number | null, title?: string, reason: string }>}
 */
export async function decideRenovate({ api, repo, sha, branch, required, log = console.log }) {
  checkTarget(repo, sha)
  const no = (reason, pr = null) => {
    log(`Not merging${pr ? ` #${pr}` : ''}: ${reason}`)
    return { merge: false, pr, reason }
  }
  if (!String(branch ?? '').startsWith('renovate/')) return no(`${branch || 'the branch'} is not a renovate/ branch`)

  const pulls = (await api.get(`/repos/${repo}/commits/${sha}/pulls`)) ?? []
  const open = pulls.filter((p) => p.state === 'open' && p.head?.ref === branch && p.head?.repo?.full_name === repo)
  if (open.length !== 1) return no(`${open.length === 0 ? 'no' : 'more than one'} open PR from ${branch} in ${repo} has ${short(sha)}`)
  const number = open[0].number

  const raw = await api.get(`/repos/${repo}/pulls/${number}`)
  if (!raw) return no('the PR could not be read', number)
  const [files, commits, runs, statuses] = await Promise.all([
    api.all(`/repos/${repo}/pulls/${number}/files`),
    api.all(`/repos/${repo}/pulls/${number}/commits`),
    api.all(`/repos/${repo}/commits/${sha}/check-runs`, (p) => p?.check_runs ?? []),
    api.all(`/repos/${repo}/commits/${sha}/statuses`),
  ])
  const pr = prFacts(raw, files, commits)
  const checks = {
    sha,
    runs: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, app: r.app?.slug ?? null })),
    statuses: latestStatuses(statuses),
  }
  const verdict = decide(pr, checks, required)
  if (!verdict.merge) return no(verdict.reason, number)
  log(`Merge #${number} at ${short(pr.headSha)}: ${verdict.reason}`)
  return { merge: true, pr: number, title: pr.title, reason: verdict.reason }
}

/** Throws unless `repo` is owner/name and `sha` a full commit SHA. */
function checkTarget(repo, sha) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')) throw new Error(`${repo || 'the repository'} isn't owner/name`)
  if (!SHA.test(sha ?? '')) throw new Error(`${sha || 'the head SHA'} isn't a 40-character commit SHA`)
}

/**
 * Squash-merges PR `pr` pinned to `sha`, the head decideRenovate passed, as the merge App. A merge GitHub refuses (a
 * 4xx: the head moved, or no bypass yet) is a warning; a token GitHub won't accept (401, 403) or a server error throws.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, pr: number, sha: string, title: string,
 *   log?: (line: string) => void }} opts
 * @returns {Promise<{ merged: boolean, pr: number, reason: string, refused?: boolean }>}
 */
export async function mergeRenovate({ api, repo, pr, sha, title, log = console.log }) {
  checkTarget(repo, sha)
  if (!Number.isInteger(pr) || pr <= 0) throw new Error(`${pr} isn't a PR number`)
  const res = await api.merge(repo, pr, sha, String(title ?? '').replace(/[\r\n]+/g, ' ').trim() || `Merge #${pr}`)
  if (res.status >= 200 && res.status < 300 && res.body?.merged !== false) {
    log(`Merged #${pr} at ${short(sha)} (${res.body?.sha ?? 'squash'})`)
    return { merged: true, pr, reason: `squash-merged at ${short(sha)}` }
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`merging #${pr}: ${res.status}${res.body?.message ? ` ${res.body.message}` : ''} (the merge token needs Contents and Pull requests write)`)
  }
  if (res.status >= 400 && res.status < 500) {
    const why = `GitHub refused the merge of #${pr} (${res.status}${res.body?.message ? `: ${res.body.message}` : ''}); Renovate's next run will merge it`
    log(`::warning::${why}`)
    return { merged: false, pr, reason: why, refused: true }
  }
  throw new Error(`merging #${pr}: ${res.status}${res.body?.message ? ` ${res.body.message}` : ''}`)
}

runIfMain(import.meta.url, async () => {
  const { MODE: mode, GH_TOKEN: token, REPO: repo, HEAD_SHA: sha, HEAD_BRANCH: branch } = process.env
  if (!token) throw new Error('GH_TOKEN is not set')
  const api = githubApi(token)
  if (mode === 'decide') {
    const result = await decideRenovate({ api, repo, sha, branch, required: requiredChecks(process.env.EXTRA_CHECKS) })
    output('merge', String(result.merge))
    output('pr', result.merge ? String(result.pr) : '')
    output('title', result.merge ? result.title.replace(/[\r\n]+/g, ' ') : '')
    if (!result.merge) summary(`${result.pr ? `#${result.pr}` : 'No PR'} not merged: ${result.reason}`)
  } else if (mode === 'merge') {
    const result = await mergeRenovate({ api, repo, pr: Number(process.env.PR), sha, title: process.env.TITLE })
    summary(result.merged ? `Merged #${result.pr}: ${result.reason}` : `#${result.pr} not merged: ${result.reason}`)
  } else {
    throw new Error(`MODE is ${mode || 'not set'}, not decide or merge`)
  }
})
