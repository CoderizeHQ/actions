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
  await writeFile(join(dir, 'gh'), `#!/bin/bash
case "$*" in
  "repo list "*) echo '[{"name":"bad"},{"name":"empty"}]' ;;
  *"api "*bad/contents/pnpm-lock.yaml*) echo 'gh: server error (HTTP 502)' >&2; exit 1 ;;
  *"api "*empty/contents/pnpm-lock.yaml*) echo 'X-RateLimit-Remaining: 4000'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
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
  assert.deepEqual(report.repos.map(r => r.status), ['error', 'skipped-no-lockfile'])
  assert.deepEqual(report.errors.map(e => e.repo), ['bad'])
})

/** Test update-branches dry run with a fake gh script. */
test('update-branches dry run lists what it would update', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'advisory-branch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // Create a fake gh script that simulates merged PRs and open PRs
  await writeFile(join(dir, 'gh'), `#!/bin/bash
case "$*" in
  "repo list "*) echo '[{"name":"test-repo"}]' ;;
  "pr list "*)
    if echo "$*" | grep -q -- 'merged'; then
      echo '[{"number":100,"title":"fix(deps):GHSA-p9q2-3w37-w9wr","body":"GHSA-p9q2-3w37-w9wr","mergedAt":"2026-12-30T00:00:00Z","headRefName":"fix/advisories-20261230-abc12345","files":[]}]'
    elif echo "$*" | grep -q -- 'open'; then
      echo '[{"number":101,"title":"Update deps","head":{"ref":"feature","repository":{}},draft:false,"pullRequest":true}]'
    fi
    ;;
  "pr update-branch"*)
    echo "Updated PR #101"
    ;;
  *)
    exit 2
    ;;
esac
`, { mode: 0o755 })

  const cli = fileURLToPath(new URL('./advisorySweep.mjs', import.meta.url))
  const path = join(dir, 'report.json')
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, GITHUB_TOKEN: 'fake-token' }
  await promisify(execFile)(process.execPath, [cli, '--update-branches', '--json', path], {
    env,
  })
  const report = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(report.repos.length, 1)
  assert.equal(report.repos[0].repo, 'test-repo')
  assert.ok(report.repos[0].updateBranches)
  assert.ok(report.repos[0].updateBranches.updated)
  assert.ok(report.repos[0].updateBranches.skipped)
})
