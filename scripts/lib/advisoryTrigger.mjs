import { AUDIT_STEP, isCiRun, isPrRun, latestRun, MIN_BUDGET, OWNER, RateLimitError } from './advisoryBranches.mjs'

const SEARCH = `query($q: String!, $after: String) {
  rateLimit { remaining }
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    issueCount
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

/** Return the reason to skip this PR, or undefined when its latest CI failed the audit step. */
async function checkAudit(api, pr) {
  const runsPath = `repos/${OWNER}/${pr.repository.name}/actions/runs`
  const { workflow_runs: runs } = await api.rest(`${runsPath}?head_sha=${pr.headRefOid}&per_page=100`)
  const run = latestRun(runs.filter(run => isPrRun(run, pr) && isCiRun(run)))
  if (run?.status !== 'completed' || run.conclusion !== 'failure') return 'no completed failure in latest CI'
  const { jobs } = await api.rest(`${runsPath}/${run.id}/jobs?per_page=100`)
  if (!jobs.some(job => job.steps?.some(step => step.name === AUDIT_STEP && step.conclusion === 'failure'))) {
    return `failed outside the ${AUDIT_STEP} step`
  }
}

/** Find repos with a failing audit on an open PR. checked counts PRs whose runs were fetched.
 * The shared ghApi adapter checks the budget on each GraphQL and REST response.
 */
export async function auditFailureRepos(api) {
  const q = `org:${OWNER} is:pr is:open status:failure`
  const repos = new Set()
  const skipped = []
  let checked = 0
  let after
  for (let page = 1; page <= 10; page++) {
    const { search, rateLimit } = await api.graphql(SEARCH, { q, after })
    if (rateLimit?.remaining < MIN_BUDGET) {
      throw new RateLimitError(`GitHub budget at ${rateLimit.remaining}, under ${MIN_BUDGET}; pass stopped`, { completed: true })
    }
    if (search.issueCount > 1000 || (page === 10 && search.pageInfo.hasNextPage)) {
      throw new Error('More than 1000 failing open PRs; the search cannot list them all')
    }
    for (const pr of search.nodes) {
      let reason = skipReason(pr, repos)
      if (!reason) {
        checked++
        reason = await checkAudit(api, pr)
      }
      if (reason) skipped.push({ pr: pr.url, reason })
      else repos.add(pr.repository.name)
    }
    if (!search.pageInfo.hasNextPage) break
    after = search.pageInfo.endCursor
  }
  return { repos: [...repos].sort(), checked, skipped }
}
