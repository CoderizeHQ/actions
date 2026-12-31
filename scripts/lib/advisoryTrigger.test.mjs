import assert from 'node:assert/strict'
import test from 'node:test'
import { AUDIT_STEP, ghApi, MIN_BUDGET, RateLimitError } from './advisoryBranches.mjs'
import { auditFailureRepos } from './advisoryTrigger.mjs'

function pr(number, changes = {}) {
  return {
    number, url: `pr/${number}`, headRefName: 'renovate/pkg', headRefOid: `sha${number}`,
    repository: { name: 'example' }, ...changes,
  }
}

function page(nodes, hasNextPage = false) {
  return { search: { nodes, pageInfo: { hasNextPage, endCursor: 'next' } }, rateLimit: { remaining: MIN_BUDGET } }
}

function run(number, id, conclusion = 'failure') {
  return {
    id, conclusion, status: 'completed', event: 'pull_request', head_branch: 'renovate/pkg', head_sha: `sha${number}`,
    referenced_workflows: [{ path: 'CoderizeHQ/actions/.github/workflows/ci-node.yml@main' }],
  }
}

test('skip excluded PRs and stop checking the repo after a confirmed Renovate PR', async () => {
  const paths = []
  const result = await auditFailureRepos({
    graphql: async (_, { q, after }) => {
      assert.equal(q, 'org:CoderizeHQ is:pr is:open status:failure')
      if (after === 'next') return page([pr(6)])
      assert.equal(after, undefined)
      return page([pr(1, { isDraft: true }), pr(2, { isCrossRepository: true }),
        pr(3, { repository: { name: 'old', isArchived: true } }), pr(4, { headRefName: 'fix/advisories-today' }), pr(5)], true)
    },
    rest: async path => {
      paths.push(path)
      if (path.includes('?head_sha=')) return { workflow_runs: [run(5, 15)] }
      return { jobs: [{ steps: [{ name: AUDIT_STEP, conclusion: 'failure' }] }] }
    },
  })
  assert.deepEqual(paths, ['repos/CoderizeHQ/example/actions/runs?head_sha=sha5&per_page=100',
    'repos/CoderizeHQ/example/actions/runs/15/jobs?per_page=100'])
  assert.deepEqual(result.repos, ['example'])
  assert.equal(result.checked, 1)
  assert.deepEqual(result.skipped.map(row => row.pr), ['pr/1', 'pr/2', 'pr/3', 'pr/4', 'pr/6'])
})

test('ignore an obsolete CI failure and a current failure outside the audit step', async () => {
  const result = await auditFailureRepos({
    graphql: async () => page([pr(1), pr(2)]),
    rest: async path => {
      if (path.includes('head_sha=sha1')) return { workflow_runs: [run(1, 2, 'success'), run(1, 1)] }
      if (path.includes('head_sha=sha2')) return { workflow_runs: [run(2, 3)] }
      assert.equal(path, 'repos/CoderizeHQ/example/actions/runs/3/jobs?per_page=100')
      return { jobs: [{ steps: [{ name: 'Build', conclusion: 'failure' }, { name: AUDIT_STEP, conclusion: 'success' }] }] }
    },
  })
  assert.deepEqual(result.repos, [])
  assert.equal(result.checked, 2)
})

test('stop immediately when GraphQL or REST reports low budget', async () => {
  const low = MIN_BUDGET - 1
  await assert.rejects(auditFailureRepos({ graphql: async () => ({ rateLimit: { remaining: low } }) }), RateLimitError)
  const api = ghApi(async args => {
    if (args.includes('graphql')) return JSON.stringify({ data: page([pr(1)]) })
    return `HTTP/2 200 OK\r\nx-ratelimit-remaining: ${low}\r\n\r\n{}`
  })
  await assert.rejects(auditFailureRepos(api), RateLimitError)
})
