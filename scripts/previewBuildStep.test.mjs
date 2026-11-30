// deploy-preview.yml's Build step, run for real in a temporary repo with a stand-in pnpm: build-dir is checked before
// anything builds, and a build that wrote no files fails the step, so neither an empty build-dir (the package or repo
// root itself) nor an empty folder ever reaches the store and the publish that deletes what the build lacks.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const wf = readFileSync(new URL('../.github/workflows/deploy-preview.yml', import.meta.url), 'utf8')

// The text between two markers, each there once, so a reworded step fails here instead of testing another slice.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}' in the file`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

const buildStep = between(wf, '- name: Build\n', '- uses: actions/upload-artifact')
const script = buildStep.slice(buildStep.indexOf('run: |') + 'run: |'.length)

// Stands in for pnpm: `list` finds one package, and a build writes WRITE_FILE (or only makes WRITE_DIR) and notes
// that it ran in BUILD_LOG.
const PNPM = `#!/usr/bin/env bash
case " $* " in
  *" list "*) echo '[{"name":"web"}]' ;;
  *" build "*)
    echo built >> "$BUILD_LOG"
    if [ -n "$WRITE_DIR" ]; then mkdir -p "$WRITE_DIR"; fi
    if [ -n "$WRITE_FILE" ]; then mkdir -p "$(dirname "$WRITE_FILE")" && echo page > "$WRITE_FILE"; fi
    ;;
esac
`

function run({ buildDir, pkg = '', writeFile = '', writeDir = '' }) {
  const root = mkdtempSync(path.join(tmpdir(), 'preview-build-'))
  try {
    const repo = path.join(root, 'repo')
    const bin = path.join(root, 'bin')
    mkdirSync(repo)
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'pnpm'), PNPM)
    chmodSync(path.join(bin, 'pnpm'), 0o755)
    const out = path.join(root, 'github-output')
    const log = path.join(root, 'build-log')
    writeFileSync(out, '')
    const r = spawnSync('bash', ['-c', script], {
      cwd: repo,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        PACKAGE: pkg,
        BUILD_DIR: buildDir,
        GITHUB_OUTPUT: out,
        BUILD_LOG: log,
        WRITE_FILE: writeFile,
        WRITE_DIR: writeDir,
      },
      encoding: 'utf8',
    })
    return { ...r, output: readFileSync(out, 'utf8'), built: existsSync(log) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('the Build step takes no expression into its script', () => {
  assert.doesNotMatch(script, /\$\{\{/)
})

test('an empty or unsafe build-dir fails before anything builds', () => {
  for (const pkg of ['', './apps/web']) {
    for (const buildDir of ['', '.', './dist', '/', '/tmp/site', '../dist', 'dist/../..', 'dist/', ' dist']) {
      const r = run({ buildDir, pkg, writeFile: 'index.html' })
      assert.notEqual(r.status, 0, `build-dir ${JSON.stringify(buildDir)} (package ${JSON.stringify(pkg)}) fails`)
      assert.match(r.stdout, /::error::build-dir is a folder inside the package \(dist\)/)
      assert.equal(r.built, false, `build-dir ${JSON.stringify(buildDir)}: nothing built`)
      assert.equal(r.output, '')
    }
  }
})

test('a build that wrote no folder, or an empty one, fails the step', () => {
  const missing = run({ buildDir: 'dist' })
  assert.notEqual(missing.status, 0)
  assert.match(missing.stdout, /::error::the build wrote no dist folder/)
  assert.equal(missing.output, '')

  const empty = run({ buildDir: 'dist', writeDir: 'dist/assets' })
  assert.notEqual(empty.status, 0)
  assert.match(empty.stdout, /::error::the build wrote no files to dist; refusing to publish an empty site/)
  assert.equal(empty.output, '')

  const emptyPackage = run({ buildDir: 'dist', pkg: './apps/web', writeDir: 'apps/web/dist' })
  assert.notEqual(emptyPackage.status, 0)
  assert.match(emptyPackage.stdout, /::error::the build wrote no files to apps\/web\/dist/)
})

test('a build with files hands its folder on', () => {
  const root = run({ buildDir: 'dist', writeFile: 'dist/index.html' })
  assert.equal(root.status, 0, root.stdout + root.stderr)
  assert.equal(root.output, 'dir=dist\n')

  const nested = run({ buildDir: 'out/site', writeFile: 'out/site/a/b.html' })
  assert.equal(nested.status, 0, nested.stdout + nested.stderr)
  assert.equal(nested.output, 'dir=out/site\n')

  const inPackage = run({ buildDir: 'dist', pkg: './apps/web', writeFile: 'apps/web/dist/index.html' })
  assert.equal(inPackage.status, 0, inPackage.stdout + inPackage.stderr)
  assert.equal(inPackage.output, 'dir=apps/web/dist\n')
})
