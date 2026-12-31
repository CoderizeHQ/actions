import { AUDIT_STEP, isCiRun, isPrRun, latestRun, MIN_BUDGET, OWNER, RateLimitError } from './advisoryBranches.mjs'

const SEARCH = `query($q: String!, $after: String) {
  rateLimit { remaining }
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number url isDraft isCrossRepository headRefName headRefOid repository { name isArchived }
    } }
  }
}`

function skipReason(pr, repos) {
  if (pr.isDraft) return 'draft'
  if (pr.isCrossRepository) return 'fork'
  if (pr.repository.isArchived) return 'archived'
  if (pr.headRefName.startsWith('fix/advisories-')) return 'advisory sweep branch'
  if (repos.has(pr.repository.name)) return 'repo already confirmed'
}

/** Confirm the failed step on the latest PR CI run using run and job metadata alone. */
async function checkAudit(api, pr) {
  const path = `repos/${OWNER}/${pr.repository.name}/actions/runs`
  const { workflow_runs: runs } = await api.rest(`${path}?head_sha=${pr.headRefOid}&per_page=100`)
  const run = latestRun(runs.filter(run => isPrRun(run, pr) && isCiRun(run)))
  if (!run) return 'no CI run for this PR on its head'
  if (run.status !== 'completed' || run.conclusion !== 'failure') return 'latest CI run has no completed failure'
  const { jobs } = await api.rest(`${path}/${run.id}/jobs?per_page=100`)
  if (!jobs.some(job => job.steps?.some(step => step.name === AUDIT_STEP && step.conclusion === 'failure'))) {
    return `failed outside the ${AUDIT_STEP} step`
  }
}

/** Find repos to scan. checked counts PRs whose workflow runs were requested. */
export async function auditFailureRepos(api) {
  const repos = new Set()
  const skipped = []
  let checked = 0
  let after
  for (let page = 0; page < 10; page++) {
    const { search, rateLimit } = await api.graphql(SEARCH, { q: `org:${OWNER} is:pr is:open status:failure`, after })
    if (rateLimit?.remaining < MIN_BUDGET) throw new RateLimitError(`GitHub budget under ${MIN_BUDGET}; pass stopped`, { completed: true })
    for (const pr of search.nodes) {
      let reason = skipReason(pr, repos)
      if (!reason) {
        checked++
        reason = await checkAudit(api, pr)
      }
      if (reason) skipped.push({ pr: pr.url, reason })
      else repos.add(pr.repository.name)
    }
    if (!search.pageInfo.hasNextPage) return { repos: [...repos].sort(), checked, skipped }
    after = search.pageInfo.endCursor
  }
  throw new Error('More than 1000 failing open PRs; the search cannot list them all')
}
