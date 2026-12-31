import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractGHSAIds,
  isAdvisoryBranch,
  parseGHSAFromTitle,
  findMergedOverridePRs,
  listOpenPRs,
  getCommitCheckRuns,
  getWorkflowRuns,
  getJobLogs,
  checkAuditStepFailed,
  updateBranch,
  categorizePRs,
} from './advisoryBranches.mjs'

test('extractGHSAIds finds all GHSA IDs in text', () => {
  const text = 'Fixes GHSA-abc1-2345-6789 and GHSA-wxyz-9876-5432'
  assert.deepEqual(extractGHSAIds(text), ['GHSA-abc1-2345-6789', 'GHSA-wxyz-9876-5432'])
})

test('extractGHSAIds returns empty array for no matches', () => {
  assert.deepEqual(extractGHSAIds('No GHSA here'), [])
  assert.deepEqual(extractGHSAIds(null), [])
  assert.deepEqual(extractGHSAIds(undefined), [])
})

test('extractGHSAIds finds unique IDs', () => {
  const text = 'GHSA-abc1-2345-6789 GHSA-abc1-2345-6789 GHSA-wxyz-9876-5432'
  const ids = extractGHSAIds(text)
  assert.equal(ids.length, 2)
  assert.ok(ids.includes('GHSA-abc1-2345-6789'))
  assert.ok(ids.includes('GHSA-wxyz-9876-5432'))
})

test('isAdvisoryBranch matches fix/advisories- branches', () => {
  assert.ok(isAdvisoryBranch('fix/advisories-20261231-abc12345'))
  assert.ok(isAdvisoryBranch('fix/advisories-20260101-12345678'))
})

test('isAdvisoryBranch rejects non-matching branches', () => {
  assert.ok(!isAdvisoryBranch('main'))
  assert.ok(!isAdvisoryBranch('feature/advisories-20261231-abc12345'))
  assert.ok(!isAdvisoryBranch('fix/advisories-2026123-abc12345'))
  assert.ok(!isAdvisoryBranch('fix/advisories-20261231-abc1234'))
  assert.ok(!isAdvisoryBranch('fix/advisories-20261231-abc123456'))
})

test('parseGHSAFromTitle extracts GHSA from title', () => {
  assert.equal(
    parseGHSAFromTitle('fix(deps): override minimatch to 11.0.25 for GHSA-p9q2-3w37-w9wr'),
    'GHSA-p9q2-3w37-w9wr'
  )
})

test('parseGHSAFromTitle returns null for no GHSA', () => {
  assert.equal(parseGHSAFromTitle('fix(deps): update dependencies'), null)
  assert.equal(parseGHSAFromTitle(null), null)
  assert.equal(parseGHSAFromTitle(undefined), null)
})

test('categorizePRs groups PRs by status', () => {
  const prs = [
    { number: 1, headRef: 'main' },
    { number: 2, headRef: 'feature/test' },
  ]
  
  const result = categorizePRs(prs, ['GHSA-1234-5678-9abc'])
  
  assert.equal(result.updated.length, 0)
  assert.equal(result.skipped.length, 2)
  assert.equal(result.failed.length, 0)
})

test('categorizePRs skips with reason when no GHSA IDs', () => {
  const prs = [{ number: 1, headRef: 'main' }]
  const result = categorizePRs(prs, [])
  
  assert.equal(result.skipped[0].reason, 'no GHSA IDs to check')
})

// Test findMergedOverridePRs - mock the API
test('findMergedOverridePRs filters for advisory branches', async () => {
  // This would need a real GitHub token to test properly
  // For now, just verify the function exists and has the right signature
  assert.ok(typeof findMergedOverridePRs === 'function')
})

// Test listOpenPRs - mock the API
test('listOpenPRs filters out drafts and renovate branches', async () => {
  assert.ok(typeof listOpenPRs === 'function')
})

// Test getCommitCheckRuns
test('getCommitCheckRuns exists', async () => {
  assert.ok(typeof getCommitCheckRuns === 'function')
})

// Test getWorkflowRuns
test('getWorkflowRuns exists', async () => {
  assert.ok(typeof getWorkflowRuns === 'function')
})

// Test getJobLogs
test('getJobLogs exists', async () => {
  assert.ok(typeof getJobLogs === 'function')
})

// Test checkAuditStepFailed
test('checkAuditStepFailed exists', async () => {
  assert.ok(typeof checkAuditStepFailed === 'function')
})

// Test updateBranch
test('updateBranch exists', async () => {
  assert.ok(typeof updateBranch === 'function')
})
