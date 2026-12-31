import assert from 'node:assert/strict'
import test from 'node:test'
import { decide, editWorkspace, existingPr, overrides, pullRequest, releaseAge, verify } from './advisory.mjs'

const advisory = {
  ghsa: 'GHSA-p9q2-3w37-w9wr', package: 'minimatch', severity: 'moderate',
  vulnerable: '>=11.0.0 <11.0.25', patched: '>=11.0.25',
}
const published = '2026-12-29T00:00:00Z'
const now = Date.parse('2026-12-31T00:00:00Z')
function registry(...versions) {
  const time = Object.fromEntries(versions.map(v => [v, published]))
  return { versions: time, time }
}
const metadata = registry('12.0.0', '11.0.26', '11.0.25', '11.0.20')
const locked = ['11.0.9', '11.0.13', '11.0.23']
const line = "'minimatch@>=11.0.0 <11.0.25': '^11.0.25' # GHSA-p9q2-3w37-w9wr"

test('December minimatch findings share the lowest patched compatible override', () => {
  const rows = locked.map(v => ({ ...advisory, ...decide(advisory, v, metadata, 1440, now) }))
  assert.equal(overrides(rows)[0].line, line)
  assert.equal(overrides(rows).length, 1)
})

test('selectors cannot pull an older major or zero-major minor forward', () => {
  const plan = decide({ ...advisory, vulnerable: '<11.0.25' }, locked[0], metadata, 0, now)
  assert.equal(plan.key, 'minimatch@>=11.0.0 <11.0.25')
  const zero = { ...advisory, vulnerable: '<0.3.0', patched: '>=0.2.3' }
  assert.equal(decide(zero, '0.2.1', registry('0.3.0'), 0, now).decision, 'flag')
  assert.equal(decide(zero, '0.2.1', registry('0.3.0', '0.2.3'), 0, now).key, 'minimatch@>=0.2.0 <0.3.0')
})

test('the repo age may defer a fix old enough for the default', () => {
  assert.equal(releaseAge(''), 1440)
  assert.equal(decide(advisory, locked[0], metadata, releaseAge(''), now).decision, 'fixed')
  assert.equal(decide(advisory, locked[0], metadata, releaseAge('minimumReleaseAge: 4320 # minutes'), now).decision, 'deferred')
})

const ws = [
  ['GHSA-rx28-c24h-x234', '8.23.2'], ['GHSA-w7p6-25gg-jppr', '8.23.2'],
  ['GHSA-25qv-j4h4-x525', '8.23.4'], ['GHSA-8862-65x6-997w', '8.23.4'],
].map(([ghsa, fix]) => ({ ghsa, package: 'ws', severity: 'high', vulnerable: `>=8.0.0 <${fix}`, patched: `>=${fix}` }))
const wsRegistry = registry('7.5.10', '8.23.1', '8.23.2', '8.23.3', '8.23.4', '9.0.0')
const wsLine = "'ws@>=8.0.0 <8.23.4': '^8.23.4' # GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w, GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr"

test('December ws advisories on one major merge into one line at the highest fix', () => {
  const rows = ws.map(a => ({ ...a, locked: ['8.23.1'], ...decide(a, '8.23.1', wsRegistry, 0, now) }))
  assert.deepEqual(rows.map(row => row.key), ['ws@>=8.0.0 <8.23.2', 'ws@>=8.0.0 <8.23.2', 'ws@>=8.0.0 <8.23.4', 'ws@>=8.0.0 <8.23.4'])
  assert.deepEqual(overrides(rows).map(entry => entry.line), [wsLine])
  assert.deepEqual(rows.map(row => [row.fixVersion, row.overrideLine]), Array(4).fill(['8.23.4', wsLine]))
  assert.deepEqual(pullRequest(rows).body.split('\n').filter(l => l.startsWith('- ')).map(l => l.split(' → ')[1]),
    Array(4).fill('8.23.4'))
})

test('several advisories on one selector still get the merged upper bound', () => {
  const pair = ['GHSA-rx28-c24h-x234', 'GHSA-w7p6-25gg-jppr']
    .map(ghsa => ({ ghsa, package: 'ws', severity: 'high', vulnerable: '>=8.0.0 <=8.23.1', patched: '>=8.23.2' }))
  const rows = pair.map(a => ({ ...a, ...decide(a, '8.23.1', wsRegistry, 0, now) }))
  assert.deepEqual(rows.map(row => row.key), ['ws@>=8.0.0 <=8.23.1', 'ws@>=8.0.0 <=8.23.1'])
  assert.deepEqual(overrides(rows).map(entry => entry.line),
    ["'ws@>=8.0.0 <8.23.2': '^8.23.2' # GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr"])
})

test('a deferred highest fix falls back to the highest fix not deferred', () => {
  const fresh = { ...wsRegistry, time: { ...wsRegistry.time, '8.23.4': '2026-12-30T12:00:00Z' } }
  const rows = ws.map(a => ({ ...a, ...decide(a, '8.23.1', fresh, 1440, now) }))
  assert.deepEqual(rows.map(row => row.decision), ['fixed', 'fixed', 'deferred', 'deferred'])
  assert.deepEqual(overrides(rows.filter(row => row.decision === 'fixed')).map(entry => entry.line),
    ["'ws@>=8.0.0 <8.23.2': '^8.23.2' # GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr"])
})

test('one package in two majors keeps one line per major', () => {
  const old = { ghsa: 'GHSA-3h5v-q93c-6h6q', package: 'ws', severity: 'high', vulnerable: '>=7.0.0 <7.5.10', patched: '>=7.5.10' }
  const rows = [{ ...old, ...decide(old, '7.5.9', wsRegistry, 0, now) }, { ...ws[0], ...decide(ws[0], '8.23.1', wsRegistry, 0, now) }]
  assert.deepEqual(overrides(rows).map(entry => entry.line), [
    "'ws@>=7.0.0 <7.5.10': '^7.5.10' # GHSA-3h5v-q93c-6h6q",
    "'ws@>=8.0.0 <8.23.2': '^8.23.2' # GHSA-rx28-c24h-x234",
  ])
})

test('glob fixed only in major 15 is flagged', () => {
  const glob = { package: 'glob', vulnerable: '<15', patched: '>=15' }
  assert.equal(decide(glob, '14.1.1', registry('15.0.0'), 0, now).decision, 'flag')
})

const entry = { key: 'a@<2', line: "'a@<2': '^1.9.0' # GHSA-example" }
test('append after the final entry and preserve CRLF, comments and EOF', () => {
  const input = 'overrides: # policy\r\n  b: 2 # keep\r\n# next\r\npackages: []'
  assert.equal(editWorkspace(input, [entry]), input.replace('# next', '  ' + entry.line + '\r\n# next'))
})
test('create overrides block', () => {
  assert.equal(editWorkspace('packages: []\n', [entry]), 'packages: []\noverrides:\n  ' + entry.line + '\n')
})
test('replace a matching key in place and preserve its comment', () => {
  assert.equal(editWorkspace('overrides:\n  "a@<2": 1 # old\n  b: 1\n', [entry]),
    'overrides:\n  ' + entry.line + '; old\n  b: 1\n')
})

const files = ['pnpm-lock.yaml', 'pnpm-workspace.yaml']
const lock = "packages:\n  '@scope/pkg@1.2.3':\n"
test('reject extra changes and untracked files', () => {
  assert.match(verify([...files, 'other'], '', [], lock, lock), /files/)
  assert.match(verify(files, 'untracked', [], lock, lock), /files/)
})
test('reject surviving advisory', () => assert.match(verify(files, '', [advisory.ghsa], lock, lock), /Still failing/))
test('reject a new locked major', () => {
  assert.match(verify(files, '', [], lock, lock.replace('1.2.3', '2.0.0')), /New major/)
  assert.equal(verify(files, '', [], lock, lock.replace('1.2.3', '1.2.4')), undefined)
})
test('existing PR by any author may name the advisory in title or body', () => {
  for (const field of ['title', 'body']) {
    const pr = { title: '', body: '', [field]: advisory.ghsa }
    assert.equal(existingPr([pr], advisory.ghsa), pr)
  }
})
test('commit and PR contain only the fix details', () => {
  const row = { ...advisory, locked, fixVersion: '11.0.25', overrideLine: line }
  assert.deepEqual(pullRequest([row]), {
    title: 'fix(deps): override minimatch to 11.0.25 for GHSA-p9q2-3w37-w9wr',
    body: `- ${advisory.ghsa} (moderate): minimatch 11.0.9, 11.0.13, 11.0.23 → 11.0.25\n  \`${line}\`\n\nOnly pnpm-workspace.yaml and pnpm-lock.yaml change.`,
  })
})
