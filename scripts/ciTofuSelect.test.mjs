import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { selectRoots } from './ciTofuSelect.mjs'

const roots = ['tofu', 'aws/live-apps', 'aws/live', 'aws/live-dns', 'aws/live-mail'].map((root) => ({ root, account: '123' }))
const rootsMap = roots.map(({ root }) => ({ root, job: root === 'tofu' ? 'github' : root.replace('/', '-') }))

for (const [file, jobs, expected] of [
  ['README.md', [], []],
  ['aws/live-dns/main.tf', ['aws-live-dns'], [roots[3]]],
  ['aws/live/main.tf', ['aws-live', 'aws-live-dns', 'aws-live-mail', 'aws-live-apps', 'site-files'], roots.slice(1)],
]) {
  test(`maps the platform selection for ${file} in caller order`, () => {
    const files = [file]
    const selectFromPaths = (paths) => {
      assert.deepEqual(paths, files)
      return { jobs }
    }
    assert.deepEqual(selectRoots({ roots, files, rootsMap, selectFromPaths }), expected)
  })
}

test('a missing platform module selects all roots and writes one compact line per output', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-tofu-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = path.join(dir, 'output')
  execFileSync(process.execPath, [fileURLToPath(new URL('./ciTofuSelect.mjs', import.meta.url))], {
    stdio: 'inherit',
    env: { ...process.env, ROOTS: JSON.stringify(roots, null, 2), EVENT: 'pull_request', CALLER_DIR: dir, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') },
  })
  assert.deepEqual(readFileSync(output, 'utf8').split('\n'), [`roots=${JSON.stringify(roots)}`, `count=${roots.length}`, 'unaffected=[]', ''])
})
