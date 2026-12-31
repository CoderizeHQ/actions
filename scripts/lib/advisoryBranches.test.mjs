import assert from 'node:assert/strict'
import test from 'node:test'
import { extractGhsaIds, isAdvisoryBranch, isAtBaseBranch, isDraft, isRenovateBranch, ADVISORY_BRANCH_PREFIX, RENOVATE_BRANCH_PREFIX } from './advisoryBranches.mjs'

test('isAdvisoryBranch identifies fix/advisories- branches', () => {
  assert.ok(isAdvisoryBranch('fix/advisories-20241215-abc12345'))
  assert.ok(isAdvisoryBranch('fix/advisories-20240101-xxxxxxxx'))
  assert.ok(!isAdvisoryBranch('main'))
  assert.ok(!isAdvisoryBranch('fix/other-branch'))
  assert.ok(!isAdvisoryBranch('feature/advisories-20241215-abc12345'))
})

test('isRenovateBranch identifies renovate/ branches', () => {
  assert.ok(isRenovateBranch('renovate/lock-file-maintenance'))
  assert.ok(isRenovateBranch('renovate/stability-days'))
  assert.ok(isRenovateBranch('renovate/'))
  assert.ok(!isRenovateBranch('main'))
  assert.ok(!isRenovateBranch('fix/renovate-branch'))
})

test('isDraft checks PR draft status', () => {
  assert.ok(isDraft({ draft: true }))
  assert.ok(!isDraft({ draft: false }))
  assert.ok(!isDraft({}))
})

test('isAtBaseBranch checks if head matches base', () => {
  assert.ok(isAtBaseBranch({ head: { ref: 'main' }, base: { ref: 'main' } }))
  assert.ok(!isAtBaseBranch({ head: { ref: 'feature' }, base: { ref: 'main' } }))
})

test('extractGhsaIds extracts GHSA IDs from text', () => {
  // Valid GHSA IDs using only chars from [23456789cfghjmpqrvwx]
  const text = 'Fixes GHSA-2345-6789-cfgh and GHSA-wxvw-2345-6789 and GHSA-2345-6789-cfgh (duplicate)'
  const ids = extractGhsaIds(text)
  assert.deepEqual(ids, ['GHSA-2345-6789-cfgh', 'GHSA-wxvw-2345-6789'])
})

test('extractGhsaIds handles null/undefined/empty text', () => {
  assert.deepEqual(extractGhsaIds(null), [])
  assert.deepEqual(extractGhsaIds(undefined), [])
  assert.deepEqual(extractGhsaIds(''), [])
  assert.deepEqual(extractGhsaIds('no ids here'), [])
})

test('extractGhsaIds returns unique IDs in order first seen', () => {
  // Valid GHSA IDs using only chars from [23456789cfghjmpqrvwx]
  const text = 'GHSA-2345-6789-cfgh GHSA-wxvw-2345-6789 GHSA-2345-6789-cfgh'
  assert.deepEqual(extractGhsaIds(text), ['GHSA-2345-6789-cfgh', 'GHSA-wxvw-2345-6789'])
})

test('extractGhsaIds handles various valid GHSA formats', () => {
  // GHSA IDs use a 4-character modifier after GHSA-
  // All chars must be from [23456789cfghjmpqrvwx]
  const id1 = 'GHSA-2345-6789-cfgh' // starts with digit, mixed valid chars
  const id2 = 'GHSA-cfgh-jmpq-rvwx' // all valid letters
  const id3 = 'GHSA-2345-6789-2345' // numbers only (2,3,4,5,6,7,8,9)
  const text = `${id1} and ${id2} and ${id3}`
  const ids = extractGhsaIds(text)
  assert.ok(ids.includes(id1))
  assert.ok(ids.includes(id2))
  assert.ok(ids.includes(id3))
  assert.equal(ids.length, 3)
})
