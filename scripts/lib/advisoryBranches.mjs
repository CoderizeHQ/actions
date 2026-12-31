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

export class RateLimitError extends Error {}

/** GHSA ids in `text`, each once, in GitHub's canonical case. */
export function ghsaIds(text) {
  return [...new Set((text ?? '').match(GHSA)?.map(id => 'GHSA' + id.slice(4).toLowerCase()) ?? [])]
}

/** The pass looks back to the last recorded --write pass, or LOOKBACK_DAYS when there is no record. */
export function sinceFrom(state, now) {
  const last = Date.parse(state?.lastUpdatePass ?? '')
  return new Date(Number.isNaN(last) ? Date.parse(now) - LOOKBACK_DAYS * 86400000 : last).toISOString()
}

/**
 * The GHSA ids a merged PR fixed, or null when it is no override PR: coderizehq-bot's own `fix/advisories-` PRs
 * (ids from the body), or a hand-made PR whose title names a GHSA id and that changed only the two pnpm files.
 */
export function overrideFix(pr) {
  const login = pr.author?.login?.replace(/\[bot\]$/, '')
  if (login === BOT && pr.headRefName?.startsWith('fix/advisories-')) {
    const ids = ghsaIds(pr.body)
    return ids.length ? ids : null
  }
  const paths = pr.files?.nodes?.map(file => file.path) ?? []
  const lockOnly = paths.length > 0 && pr.files.totalCount === paths.length && paths.every(path => LOCK_FILES.has(path))
  return lockOnly && ghsaIds(pr.title).length ? ghsaIds(`${pr.title}\n${pr.body ?? ''}`) : null
}

/** The lines of a job log written while `step` ran (log lines carry the runner's timestamps). */
export function stepLog(log, step) {
  const start = Date.parse(step.started_at ?? '')
  const end = Date.parse(step.completed_at ?? '')
  if (Number.isNaN(start) || Number.isNaN(end)) return log
  // Step times are whole seconds, the log's are not: widen by a second each side.
  return log.split('\n').filter(line => {
    const at = Date.parse(TIMESTAMP.exec(line)?.[1] ?? '')
    return at >= start - 1000 && at < end + 1000
  }).join('\n')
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
  // Newest first: the first run of each workflow is its latest on this head.
  const latest = [...new Map([...runs].reverse().map(run => [run.workflow_id, run])).values()]
  if (!latest.length) return skip('no CI run on its head')
  const failed = latest.filter(run => run.status === 'completed' && run.conclusion === 'failure')
  if (!failed.length) return skip(latest.some(run => run.status !== 'completed') ? 'CI still running' : 'no failed CI run')
  const audits = []
  for (const run of failed) {
    const { jobs } = await api.rest(`repos/${full}/actions/runs/${run.id}/jobs?per_page=100`)
    for (const job of jobs) {
      for (const step of job.steps ?? []) if (step.name === AUDIT_STEP && step.conclusion === 'failure') audits.push({ job, step })
    }
  }
  if (!audits.length) return skip(`failed outside the ${AUDIT_STEP} step`)
  const named = new Set()
  for (const { job, step } of audits) {
    for (const id of ghsaIds(stepLog(await api.log(`repos/${full}/actions/jobs/${job.id}/logs`), step))) named.add(id)
  }
  const ghsa = [...named].filter(id => fixed.has(id))
  if (!ghsa.length) return skip(named.size ? `audit failed only on other advisories: ${[...named].join(', ')}` : 'audit log names no advisory')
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
 * One pass. Every PR it looks at is reported as updated, would-update (a dry run), skipped or failed; an error on
 * one PR or repo is reported there and the pass carries on, except a rate limit (or a failed search), which ends it.
 * @param {{ api: any, repos?: Set<string>, since: string, write?: boolean, print?: (line: string) => void }} opts
 */
export async function updateBranchesPass({ api, repos, since, write = false, print = console.log }) {
  const result = { since, overridePrs: [], prs: [], errors: [], stopped: false }
  try {
    result.overridePrs = (await mergedOverrides(api, since)).filter(pr => !repos || repos.has(pr.repo))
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
              await updateBranch(api, repo, pr)
              row.status = 'updated'
            }
          }
        } catch (err) {
          if (err instanceof RateLimitError) throw err
          Object.assign(row, { status: 'failed', error: err.message })
        }
        result.prs.push(row)
        print(describe(row))
      }
    }
  } catch (err) {
    // A rate limit anywhere, or the merged-PR search failing: nothing more can be judged this pass.
    result.stopped = true
    result.errors.push({ repo: 'GitHub', reason: err.message })
    print(`Error: ${err.message}`)
  }
  return result
}

function budget(remaining) {
  if (remaining !== undefined && Number(remaining) < MIN_BUDGET) {
    throw new RateLimitError(`GitHub budget at ${remaining}, under ${MIN_BUDGET}; pass stopped`)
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
