import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

// An app's release downloads (platform docs/apps.md, "Release downloads"; LocalDocCheck's MSI, zips and SHA256SUMS.txt
// at downloads.localdoccheck.com, W-3628). publish-downloads.yml's build job runs the repo's code with no credentials;
// its upload job runs none of it, checks the artifact against SHA256SUMS.txt, and puts the files under releases/ and
// latest/ of coderizehq-app-<app>-media as coderizehq-app-downloads-<app> (platform aws/live/app-downloads.tf). The
// steps' own scripts are run here with bash, with stand-ins for node and aws where they are needed.

const wf = readFileSync(new URL('../.github/workflows/publish-downloads.yml', import.meta.url), 'utf8')

// The text between two markers, each of which must be there once.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}'`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

const buildJob = between(wf, '\n  build:\n', '\n  upload:\n')
const uploadJob = wf.slice(wf.indexOf('\n  upload:\n'))

// One step, from its `- name:` line (or `- uses:` prefix) to the next step or job.
const stepAt = (text, marker) => {
  assert.equal(text.split(marker).length, 2, `one '${marker}'`)
  const rest = text.slice(text.indexOf(marker))
  const next = rest.slice(marker.length).search(/\n {6}- |\n {2}[a-z][a-z0-9_-]*:\n/)
  return next === -1 ? rest : rest.slice(0, marker.length + next)
}
const step = (text, name) => stepAt(text, `- name: ${name}\n`)

// A step's run: | block, with the YAML indentation taken off, as the runner hands it to bash.
const script = (s) => {
  const at = s.indexOf('run: |\n')
  assert.ok(at > 0, 'the step has a run: | block')
  const lines = []
  for (const line of s.slice(at + 'run: |\n'.length).split('\n')) {
    if (line.trim() && !line.startsWith(' '.repeat(10))) break
    lines.push(line.slice(10))
  }
  return lines.join('\n').trimEnd() + '\n'
}

// The workflow without its comment lines, for checks on what it does rather than what it says.
const code = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')

// Every run: | block in a text.
const scripts = (text) => [...text.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])

// Runs a script as GitHub's bash shell does, with GITHUB_OUTPUT, GITHUB_STEP_SUMMARY and RUNNER_TEMP in a fresh folder.
// Stand-in commands in `bin` go first on the PATH; their calls can be logged to $CALLS.
const runScript = (body, { env = {}, bin, setup } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'publish-downloads-'))
  try {
    const out = join(dir, 'github-output')
    const summary = join(dir, 'summary')
    const calls = join(dir, 'calls.log')
    writeFileSync(out, '')
    const temp = join(dir, 'temp')
    mkdirSync(temp)
    const work = join(dir, 'work')
    mkdirSync(work)
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    for (const [name, body] of Object.entries(bin ?? {})) {
      writeFileSync(join(binDir, name), `#!/usr/bin/env bash\n${body}\n`)
      chmodSync(join(binDir, name), 0o755)
    }
    setup?.({ dir, temp, work })
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', body], {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REF_NAME: 'v1.2.0',
        RUNNER_TEMP: temp,
        CALLS: calls,
        ...env,
      },
      encoding: 'utf8',
    })
    const outputs = Object.fromEntries(
      readFileSync(out, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    )
    const log = existsSync(calls) ? readFileSync(calls, 'utf8') : ''
    const downloads = join(temp, 'downloads')
    const collected = existsSync(downloads) ? readdirSync(downloads).sort() : null
    return { ...r, outputs, log, collected, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

// A release's files and the SHA256SUMS.txt that names them, as package.mjs writes it (sorted, two spaces).
const FILES = {
  'LocalDocCheck-windows-arm64.zip': 'arm64 zip',
  'LocalDocCheck-windows-x64.zip': 'x64 zip',
  'LocalDocCheck-x64.msi': 'msi',
}
const sumsOf = (files) =>
  Object.keys(files)
    .sort()
    .map((name) => `${sha256(files[name])}  ${name}\n`)
    .join('')
const writeRelease = (folder, files = FILES, sums = sumsOf(files)) => {
  mkdirSync(folder, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(folder, name), body)
  if (sums !== null) writeFileSync(join(folder, 'SHA256SUMS.txt'), sums)
}

describe('publish-downloads.yml', () => {
  test('is a reusable workflow: app and scripts are required, the rest have defaults, and it grants nothing itself', () => {
    const inputs = between(wf, '\n    inputs:\n', '\n    outputs:\n      version:\n') + '\n'
    for (const name of ['app', 'scripts']) assert.match(inputs, new RegExp(`\\n      ${name}:\\n[^\\n]*\\n        type: string\\n        required: true\\n`))
    for (const [name, value] of [
      ['working-directory', '.'],
      ['go-version-file', "''"],
      ['apt-packages', "''"],
      ['version-env', 'RELEASE_VERSION'],
      ['dist-directory', 'dist'],
    ]) {
      assert.match(inputs, new RegExp(`\\n      ${name}:\\n[^\\n]*\\n        type: string\\n        default: ${value.replace('.', '\\.')}\\n`), name)
    }
    assert.equal(inputs.match(/required: true/g).length, 2)
    assert.match(wf, /\non:\n  workflow_call:\n/)
    assert.match(wf, /\npermissions: \{\}\n/)
  })

  test('pins every action to a commit SHA with its version, and splices nothing into a script', () => {
    const uses = wf.match(/^ +(?:- )?uses: [^\n]+/gm)
    assert.equal(uses.length, 7)
    for (const u of uses) assert.match(u, /uses: [a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, u)
    assert.doesNotMatch(code(wf), /uses: CoderizeHQ\/|@main\b|@v\d+\s*$/m)
    for (const s of scripts(wf)) assert.doesNotMatch(s, /\$\{\{/)
  })

  test('runs both jobs on GitHub-hosted ubuntu-26.04, written literally, and only from a v tag', () => {
    const runsOn = wf.match(/^ {4}runs-on: .*$/gm)
    assert.equal(runsOn.length, 2)
    for (const r of runsOn) assert.equal(r.trim(), 'runs-on: ubuntu-26.04')
    assert.doesNotMatch(code(wf), /RUNNER_LABEL/)
    const guard = "\n    if: github.ref_type == 'tag' && startsWith(github.ref_name, 'v')\n"
    assert.ok(buildJob.includes(guard), 'build is guarded')
    assert.ok(uploadJob.includes(guard), 'upload is guarded')
    assert.match(uploadJob, /\n    needs: build\n/)
  })
})

describe('the build job', () => {
  test('has no credentials: contents: read only, no id-token, secrets, environment or AWS', () => {
    assert.match(buildJob, /\n    permissions:\n      contents: read\n    outputs:\n/)
    assert.doesNotMatch(code(buildJob), /id-token|secrets\.|configure-aws-credentials|environment:|AWS_|aws /)
  })

  test('checks the run and the inputs before the checkout, which keeps no credentials', () => {
    assert.ok(buildJob.indexOf('- name: Check the run and the inputs') < buildJob.indexOf('- uses: actions/checkout@'))
    assert.match(stepAt(buildJob, '- uses: actions/checkout@'), /\n {10}persist-credentials: false\n/)
  })

  test('sets up Go from go.mod without a cache, and the distro packages, each only when asked', () => {
    const go = step(buildJob, 'Setup Go')
    assert.match(go, /\n {8}if: inputs\.go-version-file != ''\n/)
    assert.match(go, /\n {10}go-version-file: \$\{\{ inputs\.go-version-file \}\}\n {10}cache: false\n/)
    const apt = step(buildJob, "Install the build's packages")
    assert.match(apt, /\n {8}if: inputs\.apt-packages != ''\n/)
    assert.match(script(apt), /sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "\$\{packages\[@\]\}"\n/)
  })

  test('builds, collects, then uploads the release-downloads artifact from the collected folder', () => {
    const order = ['- uses: actions/checkout@', '- name: Setup pnpm and Node\n', '- name: Build and package', '- name: Collect the files', '- uses: actions/upload-artifact@'].map((m) => buildJob.indexOf(m))
    assert.deepEqual([...order].sort((a, b) => a - b), order)
    const upload = stepAt(buildJob, '- uses: actions/upload-artifact@')
    assert.match(upload, /\n {10}name: release-downloads\n {10}path: \$\{\{ runner\.temp \}\}\/downloads\/\n {10}if-no-files-found: error\n/)
  })

  describe('Check the run and the inputs', () => {
    const body = script(step(buildJob, 'Check the run and the inputs'))
    const good = {
      EVENT: 'push',
      REF_TYPE: 'tag',
      REF_NAME: 'v0.3.0',
      APP: 'localdoccheck-api',
      WORK_DIR: 'apps/desktop',
      GO_MOD: 'apps/desktop/go.mod',
      APT_PACKAGES: 'msitools zip',
      SCRIPTS: 'scripts/build.mjs scripts/package.mjs',
      VERSION_ENV: 'LOCALDOCCHECK_VERSION',
      DIST: 'dist',
    }
    const check = (env) => runScript(body, { env: { ...good, ...env } })

    test("passes LocalDocCheck's call and gives the version without the v", () => {
      const r = check({})
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.deepEqual(r.outputs, { version: '0.3.0' })
      for (const env of [{ EVENT: 'workflow_dispatch' }, { WORK_DIR: '.', GO_MOD: '', APT_PACKAGES: '' }, { VERSION_ENV: 'RELEASE_VERSION', SCRIPTS: 'build.js' }]) {
        const ok = check(env)
        assert.equal(ok.status, 0, JSON.stringify(env) + ok.stdout)
      }
    })

    test('refuses anything but a vX.Y.Z tag, and a pull request', () => {
      for (const env of [
        { REF_TYPE: 'branch', REF_NAME: 'main' },
        { REF_TYPE: 'branch', REF_NAME: 'v1.2.3' },
        { REF_NAME: 'v1.2' },
        { REF_NAME: '1.2.3' },
        { REF_NAME: 'v1.2.3-rc.1' },
        { REF_NAME: 'v01.2.3' },
        { EVENT: 'pull_request' },
        { EVENT: 'pull_request_target' },
      ]) {
        const r = check(env)
        assert.notEqual(r.status, 0, JSON.stringify(env))
        assert.deepEqual(r.outputs, {})
      }
    })

    test('refuses inputs that could leave the repo, name a bad package, or set an unrelated variable', () => {
      for (const env of [
        { APP: 'LocalDocCheck' },
        { APP: 'localdoccheck-api/../x' },
        { WORK_DIR: '../other' },
        { WORK_DIR: '/etc' },
        { WORK_DIR: 'apps/../..' },
        { DIST: '../dist' },
        { DIST: '' },
        { GO_MOD: '../go.mod' },
        { GO_MOD: 'apps/desktop/go.sum' },
        { APT_PACKAGES: 'msitools; curl x | sh' },
        { APT_PACKAGES: 'msitools --allow-unauthenticated' },
        { SCRIPTS: '' },
        { SCRIPTS: 'scripts/build.sh' },
        { SCRIPTS: '../evil.mjs' },
        { SCRIPTS: '/tmp/evil.mjs' },
        { SCRIPTS: 'scripts/build.mjs;id' },
        { VERSION_ENV: 'PATH' },
        { VERSION_ENV: 'LD_PRELOAD' },
        { VERSION_ENV: 'NODE_OPTIONS' },
        { VERSION_ENV: 'localdoccheck_version' },
      ]) {
        const r = check(env)
        assert.notEqual(r.status, 0, JSON.stringify(env))
      }
    })
  })

  test('Build and package runs each script in order with node, the version in version-env', () => {
    const body = script(step(buildJob, 'Build and package'))
    const r = runScript(body, {
      env: { SCRIPTS: 'scripts/build.mjs scripts/package.mjs', VERSION_ENV: 'LOCALDOCCHECK_VERSION', VERSION: '0.3.0' },
      bin: { node: 'echo "node $* $LOCALDOCCHECK_VERSION" >> "$CALLS"' },
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(r.log, 'node scripts/build.mjs 0.3.0\nnode scripts/package.mjs 0.3.0\n')
    const failing = runScript(body, {
      env: { SCRIPTS: 'a.mjs b.mjs', VERSION_ENV: 'RELEASE_VERSION', VERSION: '1.0.0' },
      bin: { node: 'echo "node $*" >> "$CALLS"; [ "$1" != a.mjs ]' },
    })
    assert.notEqual(failing.status, 0)
    assert.equal(failing.log, 'node a.mjs\n', 'a failing script stops the build')
  })

  describe('Collect the files', () => {
    const body = script(step(buildJob, 'Collect the files'))
    const collect = (setup) => runScript(body, { env: { DIST: 'dist' }, setup: ({ work }) => setup(join(work, 'dist')) })

    test('takes exactly the files SHA256SUMS.txt names, with it, and lists them in the summary', () => {
      const r = collect((dist) => {
        writeRelease(dist)
        writeFileSync(join(dist, 'localdoccheck-windows-amd64.exe'), 'not shipped')
      })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.deepEqual(r.collected, [...Object.keys(FILES), 'SHA256SUMS.txt'].sort())
      assert.match(r.summary, /\| `LocalDocCheck-x64\.msi` \| 3 \| `[0-9a-f]{64}` \|/)
    })

    test('fails with no SHA256SUMS.txt, an empty one, a missing file, a wrong sum, a path or a link', () => {
      const cases = {
        'no sums': (dist) => writeRelease(dist, FILES, null),
        'empty sums': (dist) => writeRelease(dist, FILES, ''),
        'a missing file': (dist) => writeRelease(dist, FILES, sumsOf({ ...FILES, 'LocalDocCheck-arm64.msi': 'x' })),
        'a wrong sum': (dist) => writeRelease(dist, FILES, sumsOf({ ...FILES, 'LocalDocCheck-x64.msi': 'other' })),
        'one space': (dist) => writeRelease(dist, FILES, sumsOf(FILES).replace('  ', ' ')),
        'a path': (dist) => {
          writeRelease(dist)
          writeFileSync(join(dist, 'SHA256SUMS.txt'), `${sumsOf(FILES)}${sha256('x')}  ../x\n`)
        },
        'a name twice': (dist) => writeRelease(dist, FILES, sumsOf(FILES) + sumsOf({ 'LocalDocCheck-x64.msi': 'msi' })),
        'the sums naming themselves': (dist) => writeRelease(dist, FILES, `${sumsOf(FILES)}${sha256('x')}  SHA256SUMS.txt\n`),
        'a link': (dist) => {
          writeRelease(dist)
          rmSync(join(dist, 'LocalDocCheck-x64.msi'))
          symlinkSync('/etc/hostname', join(dist, 'LocalDocCheck-x64.msi'))
        },
      }
      for (const [name, setup] of Object.entries(cases)) {
        const r = collect(setup)
        assert.notEqual(r.status, 0, name)
      }
    })
  })
})

describe('the upload job', () => {
  test('runs in the release environment with id-token: write only, one release at a time', () => {
    assert.match(uploadJob, /\n    environment: release\n/)
    assert.match(uploadJob, /\n    permissions:\n      id-token: write\n    steps:\n/)
    assert.match(uploadJob, /\n    concurrency:\n      group: publish-downloads-\$\{\{ github\.repository \}\}\n      cancel-in-progress: false\n/)
  })

  test("runs none of the repo's code: no checkout, no Node, no Go, no packages", () => {
    assert.doesNotMatch(code(uploadJob), /actions\/checkout|pnpm\/setup|setup-go|setup-node|apt-get|\bnode\b|pnpm |inputs\.(scripts|working-directory|dist-directory|apt-packages|go-version-file|version-env)/)
    const uses = uploadJob.match(/^ +(?:- )?uses: [^@\n]+/gm).map((u) => u.trim().replace(/^- /, ''))
    assert.deepEqual(uses, ['uses: actions/download-artifact', 'uses: aws-actions/configure-aws-credentials'])
  })

  test('checks the run, downloads and checks the files, then assumes the downloads role, then uploads', () => {
    const order = ['- name: Check the run\n', '- uses: actions/download-artifact@', '- name: Check the files', '- uses: aws-actions/configure-aws-credentials@', '- name: Upload and clear latest/'].map((m) =>
      uploadJob.indexOf(m),
    )
    assert.ok(order.every((i) => i > 0))
    assert.deepEqual([...order].sort((a, b) => a - b), order)
    assert.match(stepAt(uploadJob, '- uses: actions/download-artifact@'), /\n {10}name: release-downloads\n {10}path: \$\{\{ runner\.temp \}\}\/downloads\n/)
  })

  test('assumes coderizehq-app-downloads-<app> in the live account, its credentials reaching the upload step alone', () => {
    const aws = stepAt(uploadJob, '- uses: aws-actions/configure-aws-credentials@')
    assert.match(aws, /\n {10}role-to-assume: arn:aws:iam::243891826043:role\/coderizehq-app-downloads-\$\{\{ steps\.check\.outputs\.app \}\}\n/)
    assert.match(aws, /\n {10}output-credentials: true\n {10}output-env-credentials: false\n/)
    assert.equal(wf.match(/steps\.aws\.outputs\./g).length, 3)
    const upload = step(uploadJob, 'Upload and clear latest/')
    for (const key of ['aws-access-key-id', 'aws-secret-access-key', 'aws-session-token']) assert.ok(upload.includes(`steps.aws.outputs.${key}`), key)
  })

  describe('Check the run', () => {
    const body = script(step(uploadJob, 'Check the run'))
    const good = { EVENT: 'push', REF_TYPE: 'tag', REF_NAME: 'v0.3.0', APP: 'localdoccheck-api', BUILT: '0.3.0' }

    test('passes a tag whose version the build published, and gives the app and version', () => {
      const r = runScript(body, { env: good })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.deepEqual(r.outputs, { app: 'localdoccheck-api', version: '0.3.0' })
    })

    test('refuses a branch, a pull request, a bad app, or a version the build did not publish', () => {
      for (const env of [{ REF_TYPE: 'branch', REF_NAME: 'main' }, { EVENT: 'pull_request' }, { REF_NAME: 'v0.3' }, { APP: 'x/y' }, { BUILT: '' }, { BUILT: '0.2.9' }]) {
        const r = runScript(body, { env: { ...good, ...env } })
        assert.notEqual(r.status, 0, JSON.stringify(env))
        assert.deepEqual(r.outputs, {})
      }
    })
  })

  describe('Check the files', () => {
    const body = script(step(uploadJob, 'Check the files'))
    const checkFiles = (setup) => runScript(body, { setup: ({ temp }) => setup(join(temp, 'downloads')) })

    test('passes exactly SHA256SUMS.txt and the files it names, each matching', () => {
      const r = checkFiles((d) => writeRelease(d))
      assert.equal(r.status, 0, r.stdout + r.stderr)
    })

    test('fails on an extra file, a folder, a missing file, a wrong sum, a path, a name twice or no sums', () => {
      const cases = {
        'an extra file': (d) => {
          writeRelease(d)
          writeFileSync(join(d, 'extra.exe'), 'x')
        },
        'a folder': (d) => {
          writeRelease(d)
          mkdirSync(join(d, 'sub'))
          writeFileSync(join(d, 'sub', 'x'), 'x')
        },
        'a missing file': (d) => writeRelease(d, FILES, sumsOf({ ...FILES, 'gone.zip': 'x' })),
        'a wrong sum': (d) => writeRelease(d, FILES, sumsOf({ ...FILES, 'LocalDocCheck-x64.msi': 'tampered' })),
        'a path': (d) => writeRelease(d, FILES, `${sumsOf(FILES)}${sha256('x')}  sub/x\n`),
        'a name twice': (d) => writeRelease(d, FILES, sumsOf(FILES) + sumsOf({ 'LocalDocCheck-x64.msi': 'msi' })),
        'the sums naming themselves': (d) => writeRelease(d, FILES, `${sumsOf(FILES)}${sha256('x')}  SHA256SUMS.txt\n`),
        'empty sums': (d) => writeRelease(d, {}, ''),
        'no sums': (d) => writeRelease(d, FILES, null),
      }
      for (const [name, setup] of Object.entries(cases)) {
        const r = checkFiles(setup)
        assert.notEqual(r.status, 0, name)
      }
    })
  })

  describe('Upload and clear latest/', () => {
    const body = script(step(uploadJob, 'Upload and clear latest/'))
    const dists = (items) => JSON.stringify({ DistributionList: { Items: items } })
    const fakeAws = [
      'echo "aws $*" >> "$CALLS"',
      'case "$1 $2" in',
      '  "cloudfront list-distributions") printf "%s" "$FAKE_DISTS" ;;',
      '  "cloudfront create-invalidation") echo I2EXAMPLE ;;',
      'esac',
    ].join('\n')
    const upload = (distributions) =>
      runScript(body, {
        env: { APP: 'localdoccheck-api', VERSION: '1.2.0', FAKE_DISTS: distributions },
        bin: { aws: fakeAws },
        setup: ({ temp }) => writeRelease(join(temp, 'downloads')),
      })
    const media = { Id: 'E1EXAMPLE', Comment: 'coderizehq-app-localdoccheck-api-media' }

    test('puts every file under releases/<version>/ then latest/, SHA256SUMS.txt last in each, then clears /latest/* and waits', () => {
      const r = upload(dists([{ Id: 'E9OTHER', Comment: 'coderizehq-app-takeurown-api-media' }, media]))
      assert.equal(r.status, 0, r.stdout + r.stderr)
      const bucket = 's3://coderizehq-app-localdoccheck-api-media'
      const put = (name, prefix, type, cache) => `aws s3 cp ${name} ${bucket}/${prefix}${name} --content-type ${type} --cache-control ${cache} --only-show-errors --no-progress`
      const year = 'public, max-age=31536000, immutable'
      const five = 'public, max-age=300'
      const files = [
        ['LocalDocCheck-windows-arm64.zip', 'application/zip'],
        ['LocalDocCheck-windows-x64.zip', 'application/zip'],
        ['LocalDocCheck-x64.msi', 'application/x-msi'],
        ['SHA256SUMS.txt', 'text/plain; charset=utf-8'],
      ]
      assert.deepEqual(r.log.trimEnd().split('\n'), [
        ...files.map(([name, type]) => put(name, 'releases/1.2.0/', type, year)),
        ...files.map(([name, type]) => put(name, 'latest/', type, five)),
        'aws cloudfront list-distributions --output json',
        'aws cloudfront create-invalidation --distribution-id E1EXAMPLE --paths /latest/* --query Invalidation.Id --output text',
        'aws cloudfront wait invalidation-completed --distribution-id E1EXAMPLE --id I2EXAMPLE',
      ])
      assert.match(r.summary, /4 files from v1\.2\.0 to `s3:\/\/coderizehq-app-localdoccheck-api-media\/releases\/1\.2\.0\/` and `latest\/`/)
    })

    test('clears nothing unless exactly one distribution has the media comment', () => {
      for (const items of [[], [{ Id: 'E9OTHER', Comment: 'other' }], [media, { ...media, Id: 'E2SECOND' }]]) {
        const r = upload(dists(items))
        assert.notEqual(r.status, 0, JSON.stringify(items))
        assert.doesNotMatch(r.log, /create-invalidation/)
      }
      const none = upload(JSON.stringify({ DistributionList: { Items: null } }))
      assert.notEqual(none.status, 0)
    })

    test('uses no S3 call but cp (PutObject) and no CloudFront call but list, invalidate and wait', () => {
      const awsCalls = code(script(step(uploadJob, 'Upload and clear latest/')))
        .match(/\baws [a-z0-9-]+ [a-z0-9-]+/g)
        .map((c) => c.trim())
      assert.deepEqual([...new Set(awsCalls)].sort(), ['aws cloudfront create-invalidation', 'aws cloudfront list-distributions', 'aws cloudfront wait', 'aws s3 cp'])
    })
  })
})
