import assert from 'node:assert/strict'
import { test } from 'node:test'

import { approvalOf, decide, JAMES_ID, onlyVersionChanged, RELEASE_BOT_ID } from './releaseCheck.mjs'

const versionPatch = '@@ -1,6 +1,6 @@\n {\n   "name": "gate-test-web",\n-  "version": "0.1.0",\n+  "version": "0.1.1",\n   "private": true,'

const good = (over = {}) => ({
  sha: 'merge',
  release: { authorId: RELEASE_BOT_ID },
  pr: { merged: true, mergeSha: 'merge', authorId: RELEASE_BOT_ID, headRef: 'release-please--branches--main', headSha: 'head' },
  reviews: [{ userId: JAMES_ID, state: 'APPROVED', commitId: 'head' }],
  files: [
    { name: 'CHANGELOG.md', patch: '+## 0.1.1' },
    { name: '.release-please-manifest.json', patch: '-  ".": "0.1.0"\n+  ".": "0.1.1"' },
    { name: 'package.json', patch: versionPatch },
  ],
  ...over,
})

test('a release PR James approved, released by the release App, passes', () => {
  assert.deepEqual(decide(good()), { ok: true, reasons: [] })
})

test('a hand-made tag (no release, or a release by someone else) is refused', () => {
  assert.equal(decide(good({ release: null })).ok, false)
  assert.equal(decide(good({ release: { authorId: JAMES_ID } })).ok, false)
})

test('a tag on a commit that is not a merged release PR is refused', () => {
  assert.equal(decide(good({ pr: null, reviews: [], files: [] })).ok, false)
  const ordinary = { merged: true, mergeSha: 'merge', authorId: RELEASE_BOT_ID, headRef: 'feature/x', headSha: 'head' }
  assert.equal(decide(good({ pr: ordinary })).ok, false)
})

test('a release-please branch PR opened by someone other than the release App is refused', () => {
  const result = decide(good({ pr: { ...good().pr, authorId: JAMES_ID } }))
  assert.equal(result.ok, false)
  assert.match(result.reasons.join(' '), /not opened by the release App/)
})

test('a release PR without James’s approval at its head is refused', () => {
  assert.equal(decide(good({ reviews: [] })).ok, false)
  assert.equal(decide(good({ reviews: [{ userId: JAMES_ID, state: 'APPROVED', commitId: 'older' }] })).ok, false)
})

test('a release PR with an extra file is refused', () => {
  const files = [...good().files, { name: 'src/pages/index.astro', patch: '+<script>' }]
  const result = decide(good({ files }))
  assert.equal(result.ok, false)
  assert.match(result.reasons.join(' '), /unexpected file/)
})

test('package.json may change only its version', () => {
  assert.equal(onlyVersionChanged(versionPatch), true)
  assert.equal(onlyVersionChanged('-  "version": "0.1.0",\n+  "version": "0.1.1",\n+  "postinstall": "curl x | sh",'), false)
  assert.equal(onlyVersionChanged(undefined), false)
})

test("B375: a release PR the release App merged (James's ledger approval) passes with no review", () => {
  const pr = { ...good().pr, mergedById: RELEASE_BOT_ID }
  assert.deepEqual(decide(good({ pr, reviews: [] })), { ok: true, reasons: [] })
  assert.equal(approvalOf({ pr, reviews: [] }), 'ledger')
  // An older review, or a comment at the head, changes nothing.
  assert.equal(decide(good({ pr, reviews: [{ userId: JAMES_ID, state: 'COMMENTED', commitId: 'head' }] })).ok, true)
  // A review still wins as the approval when there is one.
  assert.equal(approvalOf({ pr, reviews: good().reviews }), 'review')
})

test('B375: merged by anyone else with no approval at the head is still refused', () => {
  for (const mergedById of [JAMES_ID, 357122915, null, undefined]) {
    const r = decide(good({ pr: { ...good().pr, mergedById }, reviews: [] }))
    assert.equal(r.ok, false, String(mergedById))
    assert.match(r.reasons.join(' '), /James did not approve/)
  }
})

test("B375: the release App's merge doesn't override James's request for changes at the head", () => {
  const pr = { ...good().pr, mergedById: RELEASE_BOT_ID }
  assert.equal(decide(good({ pr, reviews: [{ userId: JAMES_ID, state: 'CHANGES_REQUESTED', commitId: 'head' }] })).ok, false)
  assert.equal(approvalOf({ pr, reviews: [{ userId: JAMES_ID, state: 'APPROVED', commitId: 'head' }, { userId: JAMES_ID, state: 'CHANGES_REQUESTED', commitId: 'head' }] }), null)
})

test("B375: the release App's merge changes none of the other rules", () => {
  const pr = { ...good().pr, mergedById: RELEASE_BOT_ID }
  assert.equal(decide(good({ pr, reviews: [], release: null })).ok, false)
  assert.equal(decide(good({ pr: { ...pr, authorId: JAMES_ID }, reviews: [] })).ok, false)
  assert.equal(decide(good({ pr: { ...pr, headRef: 'feature/x' }, reviews: [] })).ok, false)
  assert.equal(decide(good({ pr: { ...pr, mergeSha: 'other' }, reviews: [] })).ok, false)
  assert.equal(decide(good({ pr, reviews: [], files: [...good().files, { name: 'src/x.js', patch: '+x' }] })).ok, false)
})
