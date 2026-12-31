// The advisory sweep's --update-branches pass: once an override PR merges, bring the open PRs whose audit still
// failed on its advisories up to date with their base, so their next CI run audits the fixed lockfile.
// Re-running a PR's checks reuses its old merge ref; only a new merge commit with the base clears the audit.

export const OWNER = 'CoderizeHQ'
export const BOT = 'coderizehq-bot'
export const AUDIT_STEP = 'Dependency audit'
export const LOOKBACK_DAYS = 7
/** Stop before the shared coderizehq-bot bucket falls under this (github-api-budget). */
export const MIN_BUDGET = 1000
const LOCK_FILES = new Set(['pnpm-workspace.yaml', 'pnpm-lock.yaml'])
const GHSA = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/gi
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) /
/** A step's first line in a job log: `##[group]Run <its command>`. */
const RUN_HEADER = /^##\[group\]Run /
/** The audit step's command, in ci-node and ci-site alike. */
const AUDIT_COMMAND = /auditCheck\.mjs/
/** An error line of the audit step (the runner turns auditCheck.mjs's `::error::` into `##[error]`). */
const ERROR_LINE = /^(?:##\[error\]|::error(?:\s[^:]*)?::)/
/**
 * The id in auditCheck.mjs's line for a failing advisory, `<module> <versions>: GHSA-… [<severity>] <title> …`
 * (judgeAudit). Its other errors (an expired or malformed ignore, pnpm's own auditConfig) name an id another way.
 */
const ADVISORY_ID = /: (GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}) \[(?:moderate|high|critical)\] /i
/** The reusable workflows that run the Dependency audit step. */
const CI_WORKFLOW = /^CoderizeHQ\/actions\/\.github\/workflows\/ci-(?:node|site)\.yml@/
/** The bot's PR body lists each advisory it fixed as `- GHSA-… (severity): …` (lib/advisory.mjs pullRequest). */
const FIXED_LINE = /^- (GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}) \(/gim
const PR_EVENTS = new Set(['pull_request', 'pull_request_target'])

/**
 * GitHub's budget ran low or out: the pass stops. `completed` is true when the call that hit it went through anyway
 * (its answer carried a budget under MIN_BUDGET), so an update it made is still reported.
 */
export class RateLimitError extends Error {
  constructor(message, { completed = false } = {}) {
    super(message)
    this.completed = completed
  }
}

/** GHSA ids in `text`, each once, in GitHub's canonical case. */
export function ghsaIds(text) {
  return [...new Set((text ?? '').match(GHSA)?.map(id => 'GHSA' + id.slice(4).toLowerCase()) ?? [])]
}

/**
 * Where the pass looks back to for one repo: its last clean --write pass, recorded per repo in the state file's
 * `updatePasses`, or LOOKBACK_DAYS when there is no record. A pass limited with --repo leaves the others' records.
 */
export function sinceFor(state, repo, now) {
  const last = Date.parse(state?.updatePasses?.[repo] ?? '')
  return new Date(Number.isNaN(last) ? Date.parse(now) - LOOKBACK_DAYS * 86400000 : last).toISOString()
}

/**
 * The GHSA ids a merged PR fixed, or null when it is no override PR: coderizehq-bot's own `fix/advisories-` PRs
 * (the ids its body lists as fixed), or a hand-made PR whose title names a GHSA id and that changed only the two
 * pnpm files (the title's ids only: its body may name advisories it left open).
 */
export function overrideFix(pr) {
  const login = pr.author?.login?.replace(/\[bot\]$/, '')
  if (login === BOT && pr.headRefName?.startsWith('fix/advisories-')) {
    const ids = ghsaIds([...(pr.body ?? '').matchAll(FIXED_LINE)].map(m => m[1]).join(' '))
    return ids.length ? ids : null
  }
  const paths = pr.files?.nodes?.map(file => file.path) ?? []
  const lockOnly = paths.length > 0 && pr.files.totalCount === paths.length && paths.every(path => LOCK_FILES.has(path))
  const ids = ghsaIds(pr.title)
  return lockOnly && ids.length ? ids : null
}

/**
 * The audit step's own lines in a job log, without the timestamps: from its `##[group]Run …auditCheck.mjs` header
 * to the next step's header or the job's post steps. null when that can't be told for sure: the step has no times,
 * a line has no timestamp, no such header (or more than one) starts inside the step's time, or the section runs on
 * past the step's end. Step times are whole seconds and the log's are not, so each side allows one second.
 */
export function stepLog(log, step) {
  const start = Date.parse(step.started_at ?? '')
  const end = Date.parse(step.completed_at ?? '')
  if (Number.isNaN(start) || Number.isNaN(end)) return null
  const lines = []
  for (const raw of log.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw) continue
    const m = TIMESTAMP.exec(raw)
    if (!m) return null
    lines.push({ at: Date.parse(m[1]), text: raw.slice(m[0].length) })
  }
  const within = at => at >= start - 1000 && at < end + 1000
  const headers = lines.flatMap((line, i) => RUN_HEADER.test(line.text) && AUDIT_COMMAND.test(line.text) && within(line.at) ? [i] : [])
  if (headers.length !== 1) return null
  const from = headers[0]
  let to = lines.findIndex((line, i) => i > from && (RUN_HEADER.test(line.text) || line.text.startsWith('Post job cleanup')))
  if (to === -1) to = lines.length
  if (!within(lines[to - 1].at)) return null
  return lines.slice(from, to).map(line => line.text)
}

/**
 * The advisories the audit step failed on: the ids of its failing-advisory error lines only. Never its notices
 * (ignored or unused ids), nor its other errors, such as an expired ignore that names an id.
 */
export function failingIds(lines) {
  return ghsaIds(lines.filter(line => ERROR_LINE.test(line)).map(line => ADVISORY_ID.exec(line)?.[1] ?? '').join(' '))
}

/** A run of this PR's own CI: a pull_request run on its current head and branch, for this PR. */
export function isPrRun(run, pr) {
  return PR_EVENTS.has(run.event) && run.head_sha === pr.headRefOid && run.head_branch === pr.headRefName
    && (!run.pull_requests?.length || run.pull_requests.some(p => p.number === pr.number))
}

/** A run of the fleet's CI: its workflow calls ci-node or ci-site, the reusable workflows with the audit step. */
export function isCiRun(run) {
  return (run.referenced_workflows ?? []).some(ref => CI_WORKFLOW.test(ref.path ?? ''))
}

/**
 * The newest of `runs`, whatever order the API lists them in: by when its latest attempt started (a re-run keeps
 * its run's id and created_at, and moves run_started_at), then created_at, then id. undefined for none.
 */
export function latestRun(runs) {
  const key = run => [Date.parse(run.run_started_at ?? '') || 0, Date.parse(run.created_at ?? '') || 0, run.id]
  let newest
  for (const run of runs) {
    if (!newest) { newest = run; continue }
    const [a, b] = [key(run), key(newest)]
    const i = a.findIndex((value, j) => value !== b[j])
    if (i !== -1 && a[i] > b[i]) newest = run
  }
  return newest
}

const SEARCH = `query($q: String!, $after: String) {
  rateLimit { remaining }
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number title body url mergedAt headRefName author { login } repository { name }
      files(first: 3) { totalCount nodes { path } }
    } }
  }
}`

const OPEN = `query($owner: String!, $name: String!, $after: String) {
  rateLimit { remaining }
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { number url isDraft isCrossRepository headRefName headRefOid baseRefName }
    }
  }
}`

/** The fleet's override PRs merged since `since`, from one org-wide search (10 pages at most, the search cap). */
export async function mergedOverrides(api, since) {
  const q = `org:${OWNER} is:pr is:merged merged:>=${since.replace(/(\.\d+)?Z$/, '+00:00')}`
  const found = []
  let after
  for (let page = 0; page < 10; page++) {
    const { search } = await api.graphql(SEARCH, { q, after })
    for (const pr of search.nodes) {
      const ghsa = pr.number && overrideFix(pr)
      if (ghsa) found.push({ repo: pr.repository.name, number: pr.number, url: pr.url, mergedAt: pr.mergedAt, ghsa })
    }
    if (!search.pageInfo.hasNextPage) return found
    after = search.pageInfo.endCursor
  }
  throw new Error('More than 1000 merged PRs since ' + since + '; the search cannot list them all')
}

export async function openPrs(api, repo) {
  const prs = []
  let after
  for (let page = 0; page < 20; page++) {
    const { repository } = await api.graphql(OPEN, { owner: OWNER, name: repo, after })
    const list = repository.pullRequests
    prs.push(...list.nodes)
    if (!list.pageInfo.hasNextPage) return prs
    after = list.pageInfo.endCursor
  }
  throw new Error('More than 2000 open PRs')
}

/**
 * Whether to update one open PR. `fixed` holds the GHSA ids the repo's merged override PRs fixed.
 * @returns {Promise<{ pick: true, ghsa: string[] } | { pick: false, reason: string }>}
 */
export async function judgePr(api, repo, pr, fixed) {
  const skip = reason => ({ pick: false, reason })
  if (pr.isDraft) return skip('draft')
  if (pr.isCrossRepository) return skip('fork')
  if (pr.headRefName.startsWith('renovate/')) return skip('renovate branch')
  const full = `${OWNER}/${repo}`
  const { workflow_runs: runs } = await api.rest(`repos/${full}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`)
  // Only the PR's latest CI run counts: the newest run, on its head, of a workflow that calls ci-node or ci-site.
  // Other workflows (image builds, a push run, another PR's run on the same commit) say nothing about its audit, and
  // an older CI run, of the same workflow or another, is outdated by the newer one.
  const latest = latestRun(runs.filter(run => isPrRun(run, pr) && isCiRun(run)))
  if (!latest) return skip('no CI run for this PR on its head')
  if (latest.status !== 'completed') return skip('CI still running')
  if (latest.conclusion !== 'failure') return skip('latest CI run did not fail')
  const audits = []
  const { jobs } = await api.rest(`repos/${full}/actions/runs/${latest.id}/jobs?per_page=100`)
  for (const job of jobs) {
    for (const step of job.steps ?? []) if (step.name === AUDIT_STEP && step.conclusion === 'failure') audits.push({ job, step })
  }
  if (!audits.length) return skip(`failed outside the ${AUDIT_STEP} step`)
  const named = new Set()
  let unclear = false
  for (const { job, step } of audits) {
    const lines = stepLog(await api.log(`repos/${full}/actions/jobs/${job.id}/logs`), step)
    if (!lines) unclear = true
    else for (const id of failingIds(lines)) named.add(id)
  }
  const ghsa = [...named].filter(id => fixed.has(id))
  if (!ghsa.length) {
    if (unclear) return skip(`could not find the ${AUDIT_STEP} step's own lines in the job log`)
    return skip(named.size ? `audit failed only on other advisories: ${[...named].join(', ')}` : 'audit failed on no advisory')
  }
  const compare = await api.rest(`repos/${full}/compare/${encodeURIComponent(pr.baseRefName)}...${pr.headRefOid}?per_page=1`)
  if (!compare.behind_by) return skip(`already up to date with ${pr.baseRefName}`)
  return { pick: true, ghsa }
}

/** What `gh pr update-branch` does (a merge of the base into the PR), held to the head the pass judged. */
export function updateBranch(api, repo, pr) {
  return api.rest(`repos/${OWNER}/${repo}/pulls/${pr.number}/update-branch`, {
    method: 'PUT', fields: { expected_head_sha: pr.headRefOid },
  })
}

export function describe(row) {
  const status = row.status === 'skipped' ? `skipped (${row.reason})` : row.status === 'failed' ? `failed (${row.error})` : row.status
  return `${status} ${OWNER}/${row.repo}#${row.number}${row.ghsa ? ' ' + row.ghsa.join(', ') : ''}`
}

/**
 * One pass over `repos`. Every PR it looks at is reported as updated, would-update (a dry run), skipped or failed;
 * an error on one PR or repo is reported there and the pass carries on, except a rate limit (or a failed search),
 * which ends it. Each repo looks back to its own last pass (`sinceFor`); `passed` lists the repos the pass covered
 * with no error and no failed update, the only ones whose record may move on.
 * @param {{ api: any, repos: Set<string>, state?: any, now: string, write?: boolean, print?: (line: string) => void }} opts
 */
export async function updateBranchesPass({ api, repos, state = {}, now, write = false, print = console.log }) {
  const sinces = new Map([...repos].map(repo => [repo, sinceFor(state, repo, now)]))
  const since = [...sinces.values()].sort()[0] ?? sinceFor({}, '', now)
  const result = { since, overridePrs: [], prs: [], errors: [], stopped: false, passed: [] }
  const troubled = new Set()
  try {
    result.overridePrs = (await mergedOverrides(api, since))
      .filter(pr => sinces.has(pr.repo) && Date.parse(pr.mergedAt) >= Date.parse(sinces.get(pr.repo)))
    const fixed = new Map()
    for (const pr of result.overridePrs) {
      if (!fixed.has(pr.repo)) fixed.set(pr.repo, new Set())
      for (const id of pr.ghsa) fixed.get(pr.repo).add(id)
    }
    for (const [repo, ids] of [...fixed].sort(([a], [b]) => a.localeCompare(b))) {
      let prs
      try {
        prs = await openPrs(api, repo)
      } catch (err) {
        if (err instanceof RateLimitError) throw err
        troubled.add(repo)
        result.errors.push({ repo, reason: err.message })
        print(`Error: ${repo} ${err.message}`)
        continue
      }
      for (const pr of prs) {
        const row = { repo, number: pr.number, url: pr.url }
        try {
          const verdict = await judgePr(api, repo, pr, ids)
          if (!verdict.pick) Object.assign(row, { status: 'skipped', reason: verdict.reason })
          else {
            row.ghsa = verdict.ghsa
            if (!write) row.status = 'would-update'
            else {
              try {
                await updateBranch(api, repo, pr)
              } catch (err) {
                // The update went through, but its answer took the budget under MIN_BUDGET: report it, then stop.
                if (err instanceof RateLimitError && err.completed) {
                  row.status = 'updated'
                  result.prs.push(row)
                  print(describe(row))
                }
                throw err
              }
              row.status = 'updated'
            }
          }
        } catch (err) {
          if (err instanceof RateLimitError) throw err
          troubled.add(repo)
          Object.assign(row, { status: 'failed', error: err.message })
        }
        result.prs.push(row)
        print(describe(row))
      }
    }
    result.passed = [...repos].filter(repo => !troubled.has(repo)).sort()
  } catch (err) {
    // A rate limit anywhere, or the merged-PR search failing: nothing more can be judged this pass.
    result.stopped = true
    result.errors.push({ repo: 'GitHub', reason: err.message })
    print(`Error: ${err.message}`)
  }
  return result
}

/** Throws once the budget a completed call reported is under MIN_BUDGET. */
function budget(remaining) {
  if (remaining !== undefined && Number(remaining) < MIN_BUDGET) {
    throw new RateLimitError(`GitHub budget at ${remaining}, under ${MIN_BUDGET}; pass stopped`, { completed: true })
  }
}

/**
 * The pass's GitHub calls through the gh CLI, one at a time. `run(args)` returns stdout and throws an Error whose
 * message is gh's stderr. A rate-limit answer, or a budget under MIN_BUDGET, throws RateLimitError.
 */
export function ghApi(run) {
  async function call(args) {
    try {
      return await run(args)
    } catch (err) {
      if (/rate limit/i.test(err.message)) throw new RateLimitError(err.message)
      throw err
    }
  }
  return {
    async rest(path, { method = 'GET', fields = {} } = {}) {
      const args = ['api', '-i', '--method', method, path]
      for (const [key, value] of Object.entries(fields)) args.push('-f', `${key}=${value}`)
      const out = await call(args)
      const split = /\r?\n\r?\n/.exec(out)
      const head = split ? out.slice(0, split.index) : out
      budget(/^x-ratelimit-remaining:\s*(\d+)/im.exec(head)?.[1])
      const body = split ? out.slice(split.index + split[0].length).trim() : ''
      return body ? JSON.parse(body) : null
    },
    async graphql(query, variables) {
      const args = ['api', 'graphql', '-f', `query=${query}`]
      for (const [key, value] of Object.entries(variables)) if (value !== undefined) args.push('-f', `${key}=${value}`)
      const { data, errors } = JSON.parse(await call(args))
      if (errors?.length) {
        const message = errors.map(e => e.message).join('; ')
        throw /rate limit/i.test(message) ? new RateLimitError(message) : new Error(message)
      }
      budget(data.rateLimit?.remaining)
      return data
    },
    // The logs endpoint redirects to a download that carries no rate-limit headers.
    log: path => call(['api', path]),
  }
}
