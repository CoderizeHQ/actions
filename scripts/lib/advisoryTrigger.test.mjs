import assert from 'node:assert/strict'
import test from 'node:test'
import { AUDIT_STEP, ghApi, MIN_BUDGET, OWNER, RateLimitError } from './advisoryBranches.mjs'
import { auditFailureRepos } from './advisoryTrigger.mjs'

function pr(number, fields = {}) {
  return { number, repository: { name: 'example' }, url: `https://github.com/${OWNER}/example/pull/${number}`,
    headRefName: 'renovate/update', headRefOid: `sha${number}`, ...fields }
}

function search(nodes) {
  return { search: { nodes, pageInfo: { hasNextPage: false } } }
}

function run(id, conclusion = 'failure') {
  return { id, conclusion, status: 'completed', head_sha: 'sha1', head_branch: 'renovate/update',
    event: 'pull_request', referenced_workflows: [{ path: `${OWNER}/actions/.github/workflows/ci-node.yml@main` }] }
}

test('draft, fork, archived and sweep PRs skip before any REST call', async () => {
  const nodes = [pr(1, { isDraft: true }), pr(2, { isCrossRepository: true }),
    pr(3, { repository: { name: 'old', isArchived: true } }), pr(4, { headRefName: 'fix/advisories-123' })]
  const result = await auditFailureRepos({ graphql: async () => search(nodes) })
  assert.deepEqual(result.repos, [])
  assert.equal(result.checked, 0)
  assert.deepEqual(result.skipped.map(row => row.pr), nodes.map(row => row.url))
})

test('Renovate audit failure confirms the repo once across search pages', async () => {
  const calls = []
  const result = await auditFailureRepos({
    graphql: async (_, { q, after }) => {
      assert.equal(q, `org:${OWNER} is:pr is:open status:failure`)
      if (after === 'next') return search([pr(2)])
      return { search: { nodes: [pr(1)], pageInfo: { hasNextPage: true, endCursor: 'next' } } }
    },
    rest: async path => {
      calls.push(path)
      if (path.includes('head_sha')) return { workflow_runs: [run(1)] }
      return { jobs: [{ steps: [{ name: AUDIT_STEP, conclusion: 'failure' }] }] }
    },
  })
  assert.deepEqual(result.repos, ['example'])
  assert.equal(result.checked, 1)
  assert.deepEqual(calls, [`repos/${OWNER}/example/actions/runs?head_sha=sha1&per_page=100`,
    `repos/${OWNER}/example/actions/runs/1/jobs?per_page=100`])
})

test('latest passing CI supersedes an older failure', async () => {
  const result = await auditFailureRepos({ graphql: async () => search([pr(1)]), rest: async path => {
    assert.match(path, /head_sha=/)
    return { workflow_runs: [run(2, 'success'), run(1)] }
  } })
  assert.deepEqual(result.repos, [])
})

test('a failure outside Dependency audit does not qualify', async () => {
  const result = await auditFailureRepos({ graphql: async () => search([pr(1)]),
    rest: async path => path.includes('head_sha') ? { workflow_runs: [run(1)] }
      : { jobs: [{ steps: [{ name: AUDIT_STEP, conclusion: 'success' }, { name: 'test', conclusion: 'failure' }] }] },
  })
  assert.deepEqual(result.repos, [])
})

test('low GraphQL and REST budgets stop the lookup immediately', async () => {
  for (const lowGraphql of [true, false]) {
    let calls = 0
    const api = ghApi(async args => {
      calls++
      if (args.includes('graphql')) return JSON.stringify({ data: { ...search([pr(1)]),
        rateLimit: { remaining: MIN_BUDGET - Number(lowGraphql) } } })
      return `HTTP/2 200\r\nx-ratelimit-remaining: ${MIN_BUDGET - 1}\r\n\r\n{}`
    })
    await assert.rejects(auditFailureRepos(api), RateLimitError)
    assert.equal(calls, lowGraphql ? 1 : 2)
  }
})
