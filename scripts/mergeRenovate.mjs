// merge-renovate's step (W-3413, fleet policy): merges a site's Renovate PR for a minor or patch update as soon as its
// CI has passed, instead of waiting for Renovate's next run to merge it. It runs as the merge App, whose token the
// workflow mints for the site repo alone, on the commit a site-checks run just passed (the workflow_run event's head
// SHA and branch). It reads only GitHub's API and never the PR's code.
//
// decide() merges only when every one of these holds, and says why not otherwise:
// - the PR was opened by Renovate's App (coderizehq-renovate[bot], checked by login and, where the API gives it, user ID)
//   from a renovate/ branch in the same repository (no fork), into the default branch, and is open and not a draft;
// - it changes exactly one file, pnpm-lock.yaml, and every commit on it is Renovate's own verified commit (a push by
//   anyone else onto Renovate's branch takes it out of this path, as it takes it out of Renovate's own automerge);
// - its title and body say a minor or patch update: a title "update [dependency] X to vA.B.C" or "update all non-major
//   dependencies", and an update table whose every Change is `a.b.c` → `x.y.z` within the same major (and, for 0.x, the
//   same minor, as release-check's isMinorOrPatch reads it). Anything it can't read that way (a major, a range, a
//   digest, lock-file maintenance, a truncated body) is left for Renovate and James;
// - on the PR's current head commit, every required check (the caller's list plus renovate/stability-days) succeeded,
//   and no other check or status is failing or still running (a required check run must be GitHub Actions').
// The merge is a squash pinned to that head commit (the REST merge's `sha`), so a push after the decision makes GitHub
// refuse it. A "no" is a normal outcome (exit 0). So is a merge GitHub refuses (a 4xx, e.g. 405 until the merge App is a
// bypass actor on the `sites` ruleset): a warning, and Renovate's next run merges the PR as before.

import { RENOVATE_ID, isMinorOrPatch } from '../release-check/dependencyCheck.mjs'
import { runIfMain, summary } from './lib/report.mjs'

/** Renovate's App as the REST API (`[bot]`) and gh (`app/`) name it. */
export const RENOVATE_LOGINS = new Set(['coderizehq-renovate[bot]', 'app/coderizehq-renovate'])

/** Renovate's own status: the update's release is older than minimumReleaseAge. Always required. */
export const STABILITY = 'renovate/stability-days'

/** What the `sites` ruleset requires of every site PR (site-checks.yml). */
export const DEFAULT_REQUIRED = ['ci / ci-site', 'axe / axe']

const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
const SEMVER = /^\d+\.\d+\.\d+$/
const SHA = /^[0-9a-f]{40}$/

const short = (sha) => String(sha ?? '').slice(0, 7)

/**
 * The required check names from the workflow's `required-checks` input: comma-separated, blanks dropped.
 * @param {string | undefined} text
 * @returns {string[]}
 */
export function parseRequired(text) {
  const names = String(text ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (names.length === 0) throw new Error('required-checks names no check')
  return [...new Set(names)]
}

// Renovate's titles (base.json: semantic commits, type chore). A major names only the new major ("to v3") or says
// "(major)"; a single minor or patch names the full version; the grouped minor/patch PR is "all non-major dependencies".
const TITLE_PREFIX = /^chore\(deps\): update /
const TITLE_SUFFIX = /(?: \[security\])?$/
const TITLE_GROUP = new RegExp(`${TITLE_PREFIX.source}all non-major dependencies${TITLE_SUFFIX.source}`)
const TITLE_MAJOR = new RegExp(`${TITLE_PREFIX.source}(?:dependency )?(.+?) to v\\d+${TITLE_SUFFIX.source}`)
const TITLE_VERSION = new RegExp(`${TITLE_PREFIX.source}(?:dependency )?(.+?) to v(\\d+\\.\\d+\\.\\d+)${TITLE_SUFFIX.source}`)

/**
 * What a Renovate PR title says: a major, the minor/patch group, one update to a full version, or null when it can't
 * be read as any of those.
 * @param {string | undefined} title
 * @returns {{ kind: 'major' } | { kind: 'group' } | { kind: 'single', name: string, version: string } | null}
 */
export function titleKind(title) {
  const t = String(title ?? '')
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
  const parsed = bodyUpdates(body)
  if ('problem' in parsed) return `its update can't be classified: ${parsed.problem}`
  for (const r of parsed.rows) {
    if (r.type && r.type !== 'minor' && r.type !== 'patch') return `${r.name} is a ${r.type} update`
    if (!SEMVER.test(r.from) || !SEMVER.test(r.to)) return `${r.name} ${r.from} → ${r.to} isn't between two plain versions`
    if (r.from.split('.')[0] !== r.to.split('.')[0]) return `${r.name} ${r.from} → ${r.to} is a major update`
    if (!isMinorOrPatch(r.from, r.to)) return `${r.name} ${r.from} → ${r.to} is not a minor or patch update`
  }
  if (t.kind === 'single' && !parsed.rows.every((r) => r.to === t.version)) {
    return `its title names v${t.version}, but its update table doesn't move every row to it`
  }
  return null
}

/**
 * @typedef {{ name: string, status: string, conclusion: string | null, app?: string | null }} CheckRun the app is its App's slug
 * @typedef {{ context: string, state: string }} Status
 * @typedef {{ sha: string, runs: CheckRun[], statuses: Status[] }} Checks the check runs and statuses read for `sha`
 */

/**
 * Why a head commit's checks don't allow the merge, or [] when they do.
 * @param {string} headSha the PR's current head
 * @param {Checks} checks
 * @param {string[]} required the caller's required checks; renovate/stability-days is added
 * @returns {string[]}
 */
export function checkProblems(headSha, checks, required) {
  if (checks?.sha !== headSha) return [`its checks were read for ${short(checks?.sha)}, not its head ${short(headSha)}`]
  const problems = []
  const names = [...new Set([...required, STABILITY])]
  for (const name of names) {
    const runs = checks.runs.filter((r) => r.name === name)
    const statuses = checks.statuses.filter((s) => s.context === name)
    if (runs.length === 0 && statuses.length === 0) {
      problems.push(`required check ${name} hasn't reported on ${short(headSha)}`)
      continue
    }
    for (const r of runs) {
      // The ruleset's checks are GitHub Actions jobs; a same-named check from another App proves nothing.
      if (r.app && r.app !== 'github-actions') problems.push(`required check ${name} comes from ${r.app}, not GitHub Actions`)
      else if (r.status !== 'completed') problems.push(`required check ${name} is ${r.status}`)
      else if (r.conclusion !== 'success') problems.push(`required check ${name} is ${r.conclusion}`)
    }
    for (const s of statuses) if (s.state !== 'success') problems.push(`required status ${name} is ${s.state}`)
  }
  for (const r of checks.runs) {
    if (names.includes(r.name)) continue
    if (r.status !== 'completed') problems.push(`check ${r.name} is ${r.status}`)
    else if (!OK_CONCLUSIONS.has(r.conclusion)) problems.push(`check ${r.name} is ${r.conclusion}`)
  }
  for (const s of checks.statuses) if (!names.includes(s.context) && s.state !== 'success') problems.push(`status ${s.context} is ${s.state}`)
  return problems
}

/**
 * @typedef {{ number: number, state: string, draft: boolean, title: string, body: string | null,
 *   author: { login: string, id?: number | null }, headRef: string, headSha: string, headRepo: string | null,
 *   baseRepo: string, baseRef: string, defaultBranch: string, files: string[],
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
  if (!pr.defaultBranch || pr.baseRef !== pr.defaultBranch) reasons.push(`it targets ${pr.baseRef}, not the default branch ${pr.defaultBranch}`)
  if (pr.files.length !== 1 || pr.files[0] !== 'pnpm-lock.yaml') {
    reasons.push(`it changes ${pr.files.join(', ') || 'no files'}, not pnpm-lock.yaml alone`)
  }
  if (pr.commits.length === 0 || !pr.commits.every((c) => c.authorId === RENOVATE_ID && c.verified)) {
    reasons.push("it has commits that are not Renovate's verified commits")
  }
  const update = updateProblem(pr.title, pr.body)
  if (update) reasons.push(update)
  reasons.push(...checkProblems(pr.headSha, checks, required))
  if (reasons.length > 0) return { merge: false, reason: reasons.join('; '), reasons }
  return { merge: true, reason: `a minor or patch update, lockfile only, every required check passed on ${short(pr.headSha)}`, reasons }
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
    defaultBranch: raw.base?.repo?.default_branch ?? '',
    files: files.map((f) => f.filename),
    commits: commits.map((c) => ({ authorId: c.author?.id ?? null, verified: Boolean(c.commit?.verification?.verified) })),
  }
}

/**
 * Finds the open PR whose head is `sha` on `branch`, decides, and merges it when it passes.
 * @param {{ api: ReturnType<typeof githubApi>, repo: string, sha: string, branch: string, required: string[],
 *   log?: (line: string) => void }} opts
 * @returns {Promise<{ merged: boolean, pr: number | null, reason: string, refused?: boolean }>}
 */
export async function mergeRenovate({ api, repo, sha, branch, required, log = console.log }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')) throw new Error(`${repo || 'the repository'} isn't owner/name`)
  if (!SHA.test(sha ?? '')) throw new Error(`${sha || 'the head SHA'} isn't a 40-character commit SHA`)
  const no = (reason, pr = null) => {
    log(`Not merging${pr ? ` #${pr}` : ''}: ${reason}`)
    return { merged: false, pr, reason }
  }
  if (!String(branch ?? '').startsWith('renovate/')) return no(`${branch || 'the branch'} is not a renovate/ branch`)

  const pulls = (await api.get(`/repos/${repo}/commits/${sha}/pulls`)) ?? []
  const open = pulls.filter((p) => p.state === 'open' && p.head?.ref === branch && p.head?.repo?.full_name === repo)
  if (open.length !== 1) return no(`${open.length === 0 ? 'no' : 'more than one'} open PR from ${branch} in ${repo} has ${short(sha)}`)
  const number = open[0].number

  const raw = await api.get(`/repos/${repo}/pulls/${number}`)
  if (!raw) return no('the PR could not be read', number)
  const [files, commits, runs, status] = await Promise.all([
    api.all(`/repos/${repo}/pulls/${number}/files`),
    api.all(`/repos/${repo}/pulls/${number}/commits`),
    api.all(`/repos/${repo}/commits/${sha}/check-runs`, (p) => p?.check_runs ?? []),
    api.get(`/repos/${repo}/commits/${sha}/status?per_page=100`),
  ])
  const pr = prFacts(raw, files, commits)
  const checks = {
    sha,
    runs: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, app: r.app?.slug ?? null })),
    statuses: (status?.statuses ?? []).map((s) => ({ context: s.context, state: s.state })),
  }
  const verdict = decide(pr, checks, required)
  if (!verdict.merge) return no(verdict.reason, number)

  log(`Merging #${number} at ${short(pr.headSha)}: ${verdict.reason}`)
  const res = await api.merge(repo, number, pr.headSha, pr.title)
  if (res.status >= 200 && res.status < 300 && res.body?.merged !== false) {
    log(`Merged #${number} (${res.body?.sha ?? 'squash'})`)
    return { merged: true, pr: number, reason: verdict.reason }
  }
  if (res.status >= 400 && res.status < 500) {
    const why = `GitHub refused the merge of #${number} (${res.status}${res.body?.message ? `: ${res.body.message}` : ''}); Renovate's next run will merge it`
    log(`::warning::${why}`)
    return { merged: false, pr: number, reason: why, refused: true }
  }
  throw new Error(`merging #${number}: ${res.status}${res.body?.message ? ` ${res.body.message}` : ''}`)
}

runIfMain(import.meta.url, async () => {
  const { GH_TOKEN: token, REPO: repo, HEAD_SHA: sha, HEAD_BRANCH: branch, REQUIRED_CHECKS: requiredText } = process.env
  if (!token) throw new Error('GH_TOKEN (the merge App token) is not set')
  const result = await mergeRenovate({ api: githubApi(token), repo, sha, branch, required: parseRequired(requiredText) })
  const pr = result.pr ? `#${result.pr}` : 'No PR'
  summary(result.merged ? `Merged ${pr}: ${result.reason}` : `${pr} not merged: ${result.reason}`)
})
