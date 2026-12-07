import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

// build-app-image.yml's `platforms` input: linux/arm64 by default, as before; with linux/amd64 the build job also
// assembles an amd64 image from the same layer and base image, and the push job pushes it as <sha>-amd64.

const wf = readFileSync(new URL('../.github/workflows/build-app-image.yml', import.meta.url), 'utf8')

// The text between two markers, each of which must be there once.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}'`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

const buildJob = between(wf, '\n  build:\n', '\n  push:\n')
const pushJob = wf.slice(wf.indexOf('\n  push:\n'))
const checkStep = between(wf, '- name: Check pnpm-workspace.yaml', '- run: pnpm install --frozen-lockfile\n        working-directory: app')
const assembleStep = buildJob.slice(buildJob.indexOf('- name: Assemble the images'), buildJob.indexOf('- uses: actions/upload-artifact@'))
assert.ok(buildJob.indexOf('- name: Assemble the images') > 0 && assembleStep.length > 0, 'the assemble step comes before the uploads')
const assemble = assembleStep.slice(assembleStep.indexOf('run: |\n') + 'run: |\n'.length).replace(/^ {10}/gm, '')

test('platforms is an optional string input, linux/arm64 by default', () => {
  assert.match(wf, /\n      platforms:\n        description: [^\n]+\n        type: string\n        default: linux\/arm64\n\npermissions:/)
})

test('platforms reaches only the check and the push, through env', () => {
  assert.equal(wf.match(/inputs\.platforms/g).length, 2)
  assert.match(checkStep, /\n          PLATFORMS: \$\{\{ inputs\.platforms \}\}\n/)
  assert.match(pushJob, /\n          PLATFORMS: \$\{\{ inputs\.platforms \}\}\n/)
  assert.match(checkStep, /\n        id: check\n/)
  assert.doesNotMatch(assemble, /\$\{\{/)
})

test('the build job still has no credentials; only the push job may get a token', () => {
  assert.doesNotMatch(buildJob, /id-token|configure-aws-credentials/)
  assert.equal(wf.match(/id-token: write/g).length, 1)
  assert.match(pushJob, /\n      id-token: write\n/)
  assert.equal(wf.match(/role-to-assume: /g).length, 1)
  assert.match(pushJob, /role-to-assume: arn:aws:iam::243891826043:role\/coderizehq-app-build-\$\{\{ inputs\.app \}\}\n/)
})

test('the amd64 image goes from build to push only when the check said so, and only on main', () => {
  assert.match(buildJob, /\n    outputs:\n      amd64: \$\{\{ steps\.check\.outputs\.amd64 \}\}\n/)
  assert.match(assembleStep, /\n          ARCHES: \$\{\{ steps\.check\.outputs\.arches \}\}\n/)
  const uploads = buildJob.split('- uses: actions/upload-artifact@').slice(1)
  assert.equal(uploads.length, 2)
  assert.match(uploads[0], /\n        if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n[\s\S]*name: app-image\n[\s\S]*path: \$\{\{ runner\.temp \}\}\/image\.tar\n/)
  assert.match(
    uploads[1],
    /\n        if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && steps\.check\.outputs\.amd64 == 'true'\n[\s\S]*name: app-image-amd64\n[\s\S]*path: \$\{\{ runner\.temp \}\}\/image-amd64\.tar\n/,
  )
  const downloads = pushJob.split('- uses: actions/download-artifact@').slice(1)
  assert.equal(downloads.length, 2)
  assert.doesNotMatch(downloads[0], /\n        if:/)
  assert.match(downloads[1], /\n        if: needs\.build\.outputs\.amd64 == 'true'\n[\s\S]*name: app-image-amd64\n[\s\S]*path: \$\{\{ runner\.temp \}\}\/app-image-amd64\n/)
  assert.match(pushJob, /\n          IMAGE_TAR: \$\{\{ runner\.temp \}\}\/app-image\/image\.tar\n/)
  assert.match(pushJob, /\n          IMAGE_TAR_AMD64: \$\{\{ runner\.temp \}\}\/app-image-amd64\/image-amd64\.tar\n/)
})

// The assemble step's own script, with a stand-in crane that records its arguments and writes the image file.
const BASE = 'node:26-trixie-slim@sha256:' + 'b'.repeat(64)
const SHA = 'c'.repeat(40)
const SOURCE = 'https://github.com/CoderizeHQ/x'
const runAssemble = (arches) => {
  const dir = mkdtempSync(join(tmpdir(), 'app-image-')).replaceAll('\\', '/')
  try {
    mkdirSync(`${dir}/app/dist`, { recursive: true })
    writeFileSync(`${dir}/app/dist/server.js`, 'console.log(1)\n')
    const log = `${dir}/crane.log`
    const crane = `crane() { printf '%s\\n' "$*" >> "$CRANE_LOG"; while [ $# -gt 0 ]; do [ "$1" = -o ] && echo image > "$2"; shift; done; }\n`
    const env = { RUNNER_TEMP: dir, ARCHES: arches, ENTRY: 'dist/server.js', SOURCE, GITHUB_SHA: SHA, BASE_IMAGE: BASE, CRANE_LOG: log }
    const r = spawnSync('bash', ['-c', crane + assemble], { env: { ...process.env, ...env }, encoding: 'utf8' })
    const read = (f) => {
      try {
        return readFileSync(f, 'utf8')
      } catch {
        return null
      }
    }
    const calls = (read(log) ?? '').trim().split('\n').filter(Boolean)
    return { ...r, dir, calls, images: { arm64: read(`${dir}/image.tar`), amd64: read(`${dir}/image-amd64.tar`) } }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// One crane call, as the step makes it for each platform: only --platform and -o differ.
const mutate = (dir, platform, out) =>
  [
    `mutate ${BASE} --platform ${platform} --append ${dir}/layer.tar`,
    '--workdir /app --user 1000:1000 --entrypoint node,dist/server.js --env NODE_ENV=production',
    `--label org.opencontainers.image.revision=${SHA} --label org.opencontainers.image.source=${SOURCE}`,
    `-o ${dir}/${out}`,
  ].join(' ')

test('the default build assembles the linux/arm64 image alone, as before', () => {
  const r = runAssemble('arm64')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(r.calls, [mutate(r.dir, 'linux/arm64', 'image.tar')])
  assert.equal(r.images.arm64, 'image\n')
  assert.equal(r.images.amd64, null)
})

test('with linux/amd64 it also assembles image-amd64.tar: the same layer and settings on the base image for linux/amd64', () => {
  const r = runAssemble('arm64 amd64')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(r.calls, [mutate(r.dir, 'linux/arm64', 'image.tar'), mutate(r.dir, 'linux/amd64', 'image-amd64.tar')])
  assert.equal(r.images.amd64, 'image\n')
  assert.match(r.stdout, /linux\/amd64 image: /)
})

test('an architecture the step does not know fails the build', () => {
  const r = runAssemble('arm64 riscv64')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /::error::no image for architecture riscv64/)
})

// The check step's command, run as the workflow runs it: in the app's checkout, writing its outputs.
const script = fileURLToPath(new URL('./appImage.mjs', import.meta.url))
const runCheck = (platforms, workspace) => {
  const dir = mkdtempSync(join(tmpdir(), 'app-check-'))
  try {
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspace)
    const out = join(dir, 'github-output')
    writeFileSync(out, '')
    const env = { ...process.env, APP: 'work-ledger', PLATFORMS: platforms, GITHUB_OUTPUT: out }
    const r = spawnSync(process.execPath, [script, 'check'], { cwd: dir, env, encoding: 'utf8' })
    return { ...r, output: readFileSync(out, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const workspace = (cpu) =>
  `packages:\n  - apps/*\ninjectWorkspacePackages: true\nsupportedArchitectures:\n  os: [current, linux]\n  cpu: [${cpu}]\n  libc: [current, glibc]\n`

test('check outputs the architectures to assemble: arm64 by default, arm64 and amd64 with linux/amd64', () => {
  const arm = runCheck('linux/arm64', workspace('current, arm64'))
  assert.equal(arm.status, 0, arm.stdout)
  assert.equal(arm.output, 'arches=arm64\namd64=false\n')
  const both = runCheck('linux/arm64,linux/amd64', workspace('arm64, x64'))
  assert.equal(both.status, 0, both.stdout)
  assert.equal(both.output, 'arches=arm64 amd64\namd64=true\n')
  assert.match(both.stdout, /work-ledger: pnpm-workspace\.yaml installs ARM64 and AMD64 packages/)
})

test('check fails, with no outputs, for an amd64 build without x64 packages or an unknown platform', () => {
  const noX64 = runCheck('linux/arm64,linux/amd64', workspace('arm64'))
  assert.equal(noX64.status, 1)
  assert.match(noX64.stdout, /::error::pnpm-workspace\.yaml can't build the ARM64 and AMD64 image/)
  assert.match(noX64.stdout, /supportedArchitectures\.cpu must include x64/)
  assert.equal(noX64.output, '')
  const unknown = runCheck('linux/arm64,linux/s390x', workspace('current, arm64'))
  assert.equal(unknown.status, 1)
  assert.match(unknown.stdout, /::error::platforms: 'linux\/s390x' isn't linux\/arm64 or linux\/amd64/)
  assert.equal(unknown.output, '')
})
