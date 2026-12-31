import assert from 'node:assert/strict'
import test from 'node:test'
import { combineOverrides, decide, decisions, editWorkspace, existingPr, message, releaseAge, verify } from './advisory.mjs'

const advisory = { package: 'minimatch', ghsa: 'GHSA-p9q2-3w37-w9wr', severity: 'moderate',
  vulnerable: '>=11.0.0 <11.0.25', patched: '>=11.0.25' }
const now = Date.parse('2026-12-31')
const expected = "'minimatch@>=11.0.0 <11.0.25': '^11.0.25' # GHSA-p9q2-3w37-w9wr"
function pick(locked, versions, overrides = {}, age = 1440) {
  const entries = versions.map(v => [v, '2026-12-29'])
  return decide({ ...advisory, ...overrides }, locked,
    { versions: Object.fromEntries(entries), time: Object.fromEntries(entries) }, age, now)
}

test('all three minimatch findings pick the lowest patched caret match', () => {
  for (const v of ['11.0.9', '11.0.13', '11.0.23']) {
    const result = pick(v, ['12.0.0', '11.0.31', '11.0.25', '11.0.22'])
    assert.deepEqual(result, { decision: 'fixed', fixVersion: '11.0.25', overrideLine: expected })
  }
})

test('narrow a broad selector and respect caret limits below one', () => {
  assert.equal(pick('11.0.9', ['11.0.25'], { vulnerable: '<11.0.25' }).overrideLine, expected)
  assert.equal(pick('0.2.1', ['0.3.0'], { patched: '>=0.2.2' }).decision, 'flag')
  assert.match(pick('0.2.1', ['0.2.2'], { vulnerable: '<0.2.2', patched: '>=0.2.2' }).overrideLine, /@>=0\.2\.0 <0\.2\.2/)
})

test('glob only patched in a new major is flagged', () => {
  assert.equal(pick('14.0.1', ['15.0.0'], { package: 'glob', patched: '>=15' }).decision, 'flag')
})

test('defer based on repo release age, defaulting to one day', () => {
  assert.equal(releaseAge(''), 1440)
  assert.equal(pick('11.0.9', ['11.0.25'], {}, releaseAge('minimumReleaseAge: 4320 # minutes')).decision, 'deferred')
})

test('workspace edits preserve comments, ordering, CRLF and surrounding bytes', () => {
  const original = "overrides: # maintained\r\n  foo: 1 # keep\r\n# unrelated\r\nbar: baz"
  assert.equal(editWorkspace(original, [expected]), original.replace('# unrelated', '  ' + expected + '\r\n# unrelated'))
  assert.equal(editWorkspace('packages: []\n', [expected]), 'packages: []\noverrides:\n  ' + expected + '\n')
  const old = expected.replace('^11.0.25', '^11.0.24').replace(/# .*/, '# preserve')
  assert.equal(editWorkspace('overrides:\n  ' + old + '\n', [expected]), 'overrides:\n  ' + expected + ', preserve\n')
})

const files = ['pnpm-workspace.yaml', 'pnpm-lock.yaml']
const lock = "packages:\n  '@scope/pkg@1.2.3':\n    resolution: {}\nsnapshots:\n"
test('withhold unexpected diffs and untracked files', () => {
  assert.match(verify([...files, 'other'], '', [], lock, lock), /files/)
  assert.match(verify(files, 'other', [], lock, lock), /files/)
})
test('withhold a remaining targeted advisory', () => {
  assert.match(verify(files, '', [advisory.ghsa], lock, lock), /Still vulnerable/)
})
test('withhold a new locked major but allow patch updates', () => {
  assert.match(verify(files, '', [], lock, lock.replace('1.2.3', '2.0.0')), /New major/)
  assert.equal(verify(files, '', [], lock, lock.replace('1.2.3', '1.2.4')), undefined)
})

test('recognize any open PR mentioning the advisory', () => {
  for (const field of ['title', 'body']) assert.equal(existingPr([{ [field]: advisory.ghsa, url: 'pr1' }], advisory.ghsa), 'pr1')
  assert.equal(existingPr([{ title: 'other' }], advisory.ghsa), undefined)
})

test('commit and PR text contain just the verified dependency changes', () => {
  const { title, body } = message([{ ...advisory, locked: ['11.0.9'], fixVersion: '11.0.25', overrideLine: expected }])
  assert.equal(title, 'fix(deps): override minimatch to 11.0.25 for ' + advisory.ghsa)
  assert.equal(body, `- ${advisory.ghsa} (moderate): minimatch 11.0.9 → 11.0.25\n  \`${expected}\`\n\nOnly pnpm-workspace.yaml and pnpm-lock.yaml change.`)
})

test('group locked versions and combine advisory IDs sharing one override', () => {
  const locked = ['11.0.9', '11.0.13', '11.0.23']
  const pack = { versions: { '11.0.25': {} }, time: { '11.0.25': '2026-12-01' } }
  const [row] = decisions({ ...advisory, locked }, pack, 1440, now)
  assert.deepEqual(row.locked, locked)
  const combined = combineOverrides([row, { ...row, ghsa: 'GHSA-second' }])
  assert.deepEqual(combined.map(a => a.overrideLine), Array(2).fill(expected + ', GHSA-second'))
})
