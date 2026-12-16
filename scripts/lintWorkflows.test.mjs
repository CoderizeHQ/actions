import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// ci-node.yml's opt-in workflow lint: with lint-workflows, actionlint (the release binary, checksum-verified) checks
// every workflow file in the repo before the install; actions' own ci.yml turns it on, so a reusable workflow that
// doesn't parse can't ship again (site-checks failed at startup on every site PR on 2026-12-14, #92 to #99).

const wf = readFileSync(new URL('../.github/workflows/ci-node.yml', import.meta.url), 'utf8')
const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')

// The text between two markers, each of which must be there once.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}' in the slice`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

const step = between(wf, '- name: Lint workflows', '- name: Check the Go input')
const script = step.slice(step.indexOf('run: |') + 'run: |'.length)

test('lint-workflows is an optional boolean input, off by default', () => {
  assert.match(wf, /\n      lint-workflows:\n        type: boolean\n        default: false\n/)
  assert.doesNotMatch(between(wf, '\n      lint-workflows:\n', '\npermissions:'), /required: true/)
})

test('only the lint step reads the input, and it runs only with it', () => {
  assert.match(step, /\n        if: inputs\.lint-workflows\n/)
  assert.equal(wf.match(/inputs\.lint-workflows/g).length, 1, 'no other step depends on it')
  assert.match(step, /\n        working-directory: repo\n/)
})

test('actionlint is a pinned release binary, checksum-verified before it is unpacked', () => {
  assert.match(wf, /\n  ACTIONLINT_VERSION: \d+\.\d+\.\d+\n/)
  assert.match(wf, /\n  ACTIONLINT_SHA256: [0-9a-f]{64}\n/)
  assert.match(
    script,
    /https:\/\/github\.com\/rhysd\/actionlint\/releases\/download\/v\$\{ACTIONLINT_VERSION\}\/actionlint_\$\{ACTIONLINT_VERSION\}_linux_amd64\.tar\.gz/,
  )
  const check = script.indexOf('| sha256sum -c -')
  assert.ok(check > 0, 'the download is checked')
  assert.ok(script.includes('${ACTIONLINT_SHA256}'), 'against the pinned sum')
  assert.ok(check < script.indexOf('tar -xzf'), 'before it is unpacked')
  // No action from the marketplace: nothing to pin but the binary.
  assert.doesNotMatch(step, /uses:/)
  // Nothing from the event is spliced into the script.
  assert.doesNotMatch(script, /\$\{\{/)
})

test('actionlint checks every workflow file, with shellcheck and pyflakes off', () => {
  const runs = script.split('\n').filter((line) => line.trim().startsWith('"$RUNNER_TEMP/actionlint"'))
  // No path arguments: actionlint finds the repo's .github/workflows itself and checks every file in it.
  assert.deepEqual(
    runs.map((line) => line.trim()),
    ['"$RUNNER_TEMP/actionlint" -color -shellcheck= -pyflakes='],
  )
})

test('the lint runs after the checks on committed files and before the install', () => {
  const at = (marker) => {
    assert.equal(wf.split(marker).length, 2, `one '${marker}'`)
    return wf.indexOf(marker)
  }
  const order = ['- name: Dependency audit', '- name: Lint workflows', '- name: Install', '- name: Tests'].map(at)
  assert.deepEqual([...order].sort((a, b) => a - b), order)
})

test("actions' own ci.yml turns it on", () => {
  assert.match(ci, /\n    uses: \.\/\.github\/workflows\/ci-node\.yml\n    with:\n(?: {6}[a-z-]+: .+\n)*? {6}lint-workflows: true\n/)
})

test('ci.yml runs on every pull request, whatever its base branch', () => {
  const trigger = between(ci, '\non:\n', '\npermissions:')
  assert.match(trigger, /\n  pull_request:\n/)
  // A base-branch filter would let a PR into another branch add a broken workflow unlinted.
  assert.doesNotMatch(trigger, /branches|paths/)
})
