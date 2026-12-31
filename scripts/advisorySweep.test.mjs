import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/** Exercise discovery, failure isolation and reporting without GitHub credentials. */
test('fleet dry run reports a failed fetch separately from a missing lockfile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"bad"},{"name":"empty"},{"name":"stdout404"}]' ;;
  "api "*bad/contents/pnpm-lock.yaml) echo 'gh: server error (HTTP 502)' >&2; exit 1 ;;
  "api "*empty/contents/pnpm-lock.yaml) echo 'X-RateLimit-Remaining: 4000'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  "api "*stdout404/contents/pnpm-lock.yaml) echo 'HTTP/2.0 404 Not Found'; echo 'X-Ratelimit-Remaining: 4000'; echo 'unexpected end of JSON input' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(report.repos.map(r => r.status), ['error', 'skipped-no-lockfile', 'skipped-no-lockfile'])
  assert.deepEqual(report.errors.map(e => e.repo), ['bad'])
})

test('hasLock treats a gh HEAD failure whose stdout status line is 404 as missing lockfile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"test"}]' ;;
  "api -i --method HEAD repos/CoderizeHQ/test/contents/pnpm-lock.yaml") echo 'HTTP/2.0 404 Not Found'; echo 'X-Ratelimit-Remaining: 4000'; echo 'unexpected end of JSON input' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path, '--repo', 'test'], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.strictEqual(report.repos[0].status, 'skipped-no-lockfile')
})

test('hasLock errors on 500 status line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "repo list "*) echo '[{"name":"test"}]' ;;
  "api -i --method HEAD repos/CoderizeHQ/test/contents/pnpm-lock.yaml") echo 'HTTP/2.0 500 Internal Server Error'; echo 'X-Ratelimit-Remaining: 4000'; echo 'server error' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH }
  await promisify(execFile)(process.execPath, [cli, '--json', path, '--repo', 'test'], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.strictEqual(report.repos[0].status, 'error')
})
