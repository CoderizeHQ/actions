import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))

test('dry run isolates repos, distinguishes errors and skips, and cleans clones', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sweep-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ghsa = 'GHSA-p9q2-3w37-w9wr'
  const gh = `case "$1" in
    repo) echo '[{"name":"missing"},{"name":"broken"},{"name":"covered"}]' ;;
    api) case "$*" in
      *missing/*) echo 'HTTP 404' >&2; exit 1 ;;
      *broken/*) echo 'HTTP 503' >&2; exit 1 ;;
      *) echo 'X-RateLimit-Remaining: 4000' ;;
    esac ;;
    pr) test "$2" = list || exit 1; echo '[{"title":"${ghsa}","url":"pr-url"}]' ;;
    *) exit 1 ;;
  esac`
  const git = `case "$*" in
    *clone*) echo '{}' > package.json ;;
    'branch --show-current') echo main ;;
    *) exit 1 ;;
  esac`
  const audit = { advisories: { a: { github_advisory_id: ghsa, module_name: 'minimatch',
    severity: 'moderate', findings: [{ version: '11.0.9' }], vulnerable_versions: '<11.0.25', patched_versions: '>=11.0.25' } } }
  for (const [name, command] of Object.entries({ gh, git, pnpm: `echo '${JSON.stringify(audit)}'` })) {
    await writeFile(path.join(dir, name), '#!/bin/sh\n' + command, { mode: 0o755 })
  }
  const json = path.join(dir, 'report.json')
  await exec(process.execPath, [script, '--json', json], {
    env: { ...process.env, TMPDIR: dir, PATH: dir + path.delimiter + process.env.PATH },
  })
  const { repos, errors } = JSON.parse(await readFile(json, 'utf8'))
  assert.deepEqual(repos.map(r => r.status), ['no-lockfile', 'error', 'scanned'])
  assert.equal(errors[0].repo, 'broken')
  assert.equal(repos[2].advisories[0].decision, 'pr-exists')
  assert.deepEqual((await readdir(dir)).sort(), ['gh', 'git', 'pnpm', 'report.json'])
})
