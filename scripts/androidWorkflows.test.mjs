import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

// The mobile games' shared Android workflows (STANDARDS.md 6, "Android apps"; mobile plan B3). android-build.yml runs
// the repo's code on GitHub-hosted ubuntu-26.04 with no credentials; android-release.yml runs none of it, signs the
// AAB with the upload key from SSM (coderizehq-play-upload-<repo>, platform aws/live/play-upload.tf), checks the
// signer's fingerprint and uploads to the internal track only. The steps' own scripts are run here with bash, with
// stand-ins for keytool, jarsigner, sudo and mountpoint where they are needed.

const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')
const build = read('android-build.yml')
const release = read('android-release.yml')

// The text between two markers, each of which must be there once.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}'`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

// One step, from its `- name:` line (or `- uses:` prefix) to the next step or job.
const stepAt = (wf, marker) => {
  assert.equal(wf.split(marker).length, 2, `one '${marker}'`)
  const rest = wf.slice(wf.indexOf(marker))
  const next = rest.slice(marker.length).search(/\n {6}- |\n {2}[a-z][a-z0-9_-]*:\n/)
  return next === -1 ? rest : rest.slice(0, marker.length + next)
}
const step = (wf, name) => stepAt(wf, `- name: ${name}\n`)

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

// A workflow without its comment lines, for checks on what it does rather than what it says.
const code = (wf) =>
  wf
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')

// Every run: | block in a workflow.
const scripts = (wf) => [...wf.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])

// Runs a script as GitHub's bash shell does, with GITHUB_OUTPUT and RUNNER_TEMP in a fresh folder.
const runScript = (body, { env = {}, cwd, bin, setup } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'android-wf-'))
  try {
    const out = join(dir, 'github-output')
    const summary = join(dir, 'summary')
    writeFileSync(out, '')
    const temp = join(dir, 'temp')
    mkdirSync(temp)
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    for (const [name, code] of Object.entries(bin ?? {})) {
      writeFileSync(join(binDir, name), `#!/usr/bin/env bash\n${code}\n`)
      chmodSync(join(binDir, name), 0o755)
    }
    setup?.({ dir, temp })
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', body], {
      cwd: cwd ? cwd(dir) : dir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        RUNNER_TEMP: temp,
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
    const log = existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8') : ''
    return { ...r, outputs, log, temp, exists: (p) => existsSync(join(temp, p)) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const usesLines = (wf) => wf.match(/^ +(?:- )?uses: [^\n]+/gm)

describe('both workflows', () => {
  for (const [file, wf] of [
    ['android-build.yml', build],
    ['android-release.yml', release],
  ]) {
    test(`${file} pins every action to a commit SHA with its version, and splices nothing into a script`, () => {
      for (const u of usesLines(wf)) assert.match(u, /uses: [a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, u)
      assert.doesNotMatch(code(wf), /uses: CoderizeHQ\/|@main\b|@v\d+\s*$/m)
      for (const s of scripts(wf)) assert.doesNotMatch(s, /\$\{\{/)
    })

    test(`${file} runs every job on GitHub-hosted ubuntu-26.04, written literally`, () => {
      const runsOn = wf.match(/^ {4}runs-on: .*$/gm)
      assert.ok(runsOn.length >= 1)
      for (const r of runsOn) assert.equal(r.trim(), 'runs-on: ubuntu-26.04')
      assert.doesNotMatch(code(wf), /RUNNER_LABEL/)
    })

    test(`${file} sets up Temurin JDK 21`, () => {
      const java = stepAt(wf, '- uses: actions/setup-java@')
      assert.match(java, /\n {10}distribution: temurin\n {10}java-version: '21'\n/)
    })
  }
})

describe('android-build.yml', () => {
  test('is a reusable workflow with optional inputs; the emulator is off by default', () => {
    const inputs = between(build, '\n    inputs:\n', '\n    outputs:\n      version-name:\n')
    assert.doesNotMatch(inputs, /required: true/)
    assert.match(inputs, /\n      emulator:\n[^\n]*\n        type: boolean\n        default: false\n/)
    assert.match(inputs, /\n      build-number:\n[^\n]*\n        type: number\n        default: 0\n/)
    assert.match(inputs, /\n      app-directory:\n[^\n]*\n        type: string\n        default: \.\n/)
  })

  test('has no credentials: no id-token, no secrets, no AWS or Google sign-in', () => {
    assert.doesNotMatch(code(build), /id-token|secrets\.|configure-aws-credentials|google-github-actions|environment:/)
    assert.match(build, /\npermissions:\n  contents: read\n/)
    for (const p of build.match(/\n {4}permissions:\n((?: {6}.*\n)+)/g)) assert.equal(p, '\n    permissions:\n      contents: read\n')
  })

  test('checks the inputs before the checkout, and the checkout keeps no credentials', () => {
    assert.ok(build.indexOf('- name: Check the inputs') < build.indexOf('- uses: actions/checkout@'))
    assert.match(stepAt(build, '- uses: actions/checkout@'), /persist-credentials: false/)
  })

  test('builds the web app, syncs it, then lints, tests and builds the debug APK and unsigned AAB with Gradle', () => {
    const web = script(step(build, 'Build the web app and sync it into android/'))
    assert.deepEqual(web.trim().split('\n'), ['pnpm install --frozen-lockfile', 'pnpm run "$BUILD_SCRIPT"', 'pnpm exec cap sync android'])
    const gradle = script(step(build, 'Lint, test and build with Gradle'))
    assert.match(
      gradle,
      /sh \.\/gradlew --no-daemon -PversionCode="\$VERSION_CODE" -PversionName="\$VERSION_NAME" \\\n {2}:app:lintDebug :app:testDebugUnitTest :app:assembleDebug :app:bundleRelease\n/,
    )
    assert.ok(build.indexOf('cap sync android') < build.indexOf('- uses: actions/setup-java@'))
    assert.ok(build.indexOf('- uses: actions/setup-java@') < build.indexOf('sh ./gradlew'))
    assert.match(stepAt(build, '- uses: actions/setup-java@'), /\n {10}cache: gradle\n/)
  })

  test('uploads the debug APK and the AAB as artifacts, failing when either is missing', () => {
    const uploads = build.split('- uses: actions/upload-artifact@').slice(1, 3)
    assert.match(uploads[0], /name: android-debug-apk\n {10}path: \$\{\{ inputs\.app-directory \}\}\/android\/app\/build\/outputs\/apk\/debug\/\*\.apk\n {10}if-no-files-found: error\n/)
    assert.match(uploads[1], /name: android-release-aab\n {10}path: \$\{\{ inputs\.app-directory \}\}\/android\/app\/build\/outputs\/bundle\/release\/\*\.aab\n {10}if-no-files-found: error\n/)
    assert.match(build, /\n      aab-artifact:\n[^\n]*\n        value: android-release-aab\n/)
  })

  test('runs the emulator smoke test only with emulator, after the build, on KVM', () => {
    const smoke = build.slice(build.indexOf('\n  smoke:\n'))
    assert.match(smoke, /\n    if: inputs\.emulator\n    needs: build\n/)
    assert.match(smoke, /- name: Enable KVM\n/)
    assert.match(smoke, /- uses: reactivecircus\/android-emulator-runner@a421e43855164a8197daf9d8d40fe71c6996bb0d # v2\.38\.0\n/)
    assert.match(smoke, /\n {10}script: bash "\$RUNNER_TEMP\/smoke\.sh"\n/)
    assert.equal(build.match(/android-emulator-runner/g).length, 1)
  })

  describe('the version', () => {
    const body = script(step(build, 'Work out the version'))
    const version = (pkgVersion, { n = '0', refType = 'branch', ref = 'main' } = {}) =>
      runScript(body, {
        env: { BUILD_NUMBER: n, REF_TYPE: refType, REF_NAME: ref },
        setup: ({ dir }) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sandystreets-app', version: pkgVersion })),
      })

    test('versionName is package.json’s version; versionCode is major×1,000,000 + minor×10,000 + patch×100 + n', () => {
      for (const [v, n, code] of [
        ['0.6.0', '0', '60000'],
        ['0.6.0', '7', '60007'],
        ['1.2.3', '0', '1020300'],
        ['1.2.3', '99', '1020399'],
        ['2099.99.99', '99', '2099999999'],
      ]) {
        const r = version(v, { n })
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.deepEqual(r.outputs, { 'version-name': v, 'version-code': code })
      }
    })

    test('a release tag must match package.json and build with build-number 0', () => {
      const ok = version('1.4.0', { refType: 'tag', ref: 'v1.4.0' })
      assert.equal(ok.status, 0, ok.stdout)
      assert.equal(ok.outputs['version-code'], '1040000')
      const other = version('1.4.0', { refType: 'tag', ref: 'v1.4.1' })
      assert.equal(other.status, 1)
      assert.match(other.stdout, /tag v1\.4\.1 doesn't match package\.json's version 1\.4\.0/)
      const numbered = version('1.4.0', { refType: 'tag', ref: 'v1.4.0', n: '3' })
      assert.equal(numbered.status, 1)
      assert.match(numbered.stdout, /a release tag builds with build-number 0/)
    })

    test('refuses a version or build number that versionCode can’t hold', () => {
      for (const [v, n] of [
        ['1.2.3-beta.1', '0'],
        ['1.2', '0'],
        ['01.2.3', '0'],
        ['1.100.0', '0'],
        ['1.0.100', '0'],
        ['2100.0.0', '0'],
        ['1.0.0', '100'],
        ['1.0.0', '-1'],
        ['1.0.0', '07'],
      ]) {
        const r = version(v, { n })
        assert.equal(r.status, 1, `${v} n=${n}`)
        assert.deepEqual(r.outputs, {}, `${v} n=${n}`)
      }
    })
  })

  test('the input check refuses a folder outside the repo and a strange script name', () => {
    const body = script(step(build, 'Check the inputs'))
    const check = (APP_DIR, BUILD_SCRIPT = 'build', API_LEVEL = '36') => runScript(body, { env: { APP_DIR, BUILD_SCRIPT, API_LEVEL } }).status
    for (const ok of ['.', 'apps/game', 'game_1']) assert.equal(check(ok), 0, ok)
    for (const bad of ['/etc', '../x', 'apps/../..', 'a b', '', './']) assert.equal(check(bad), 1, bad)
    assert.equal(check('.', 'build; rm -rf /'), 1)
    assert.equal(check('.', 'build', '36; x'), 1)
  })
})

describe('android-release.yml', () => {
  test('runs in the play environment with nothing but id-token: write', () => {
    assert.match(release, /\npermissions: \{\}\n/)
    assert.match(release, /\n    environment: play\n/)
    assert.equal(release.match(/environment: /g).length, 1)
    assert.match(release, /\n    permissions:\n      id-token: write\n    steps:\n/)
  })

  test('runs none of the repo’s code: no checkout, no install, no Gradle', () => {
    assert.doesNotMatch(code(release), /actions\/checkout|pnpm|gradlew|npx|node /)
  })

  test("assumes the game's own play upload role, named from the repo, never from an input", () => {
    assert.deepEqual(release.match(/role-to-assume: .*/g), [
      'role-to-assume: arn:aws:iam::243891826043:role/coderizehq-play-upload-${{ steps.check.outputs.game }}',
    ])
    assert.doesNotMatch(between(release, '\n    inputs:\n', '\npermissions:'), /role|arn|track/i)
  })

  test('the AWS credentials reach the fetch step alone, and the run is checked before them', () => {
    const aws = stepAt(release, '- uses: aws-actions/configure-aws-credentials@')
    assert.match(aws, /\n {10}output-credentials: true\n {10}output-env-credentials: false\n/)
    assert.equal(release.match(/steps\.aws\.outputs\./g).length, 3)
    const fetch = step(release, 'Fetch the upload key')
    assert.equal(fetch.match(/steps\.aws\.outputs\./g).length, 3)
    assert.ok(release.indexOf('- name: Check the run and the settings') < release.indexOf('configure-aws-credentials@'))
  })

  test('fetches the key into a tmpfs, masks it, and keeps the password out of argv and the environment', () => {
    const fetch = script(step(release, 'Fetch the upload key'))
    assert.match(fetch, /sudo mount -t tmpfs /)
    assert.ok(fetch.indexOf('::add-mask::$password') < fetch.indexOf('> "$key_dir/password"'))
    assert.ok(fetch.indexOf('::add-mask::$keystore') < fetch.indexOf('> "$key_dir/upload.p12"'))
    assert.doesNotMatch(fetch, /GITHUB_ENV|GITHUB_OUTPUT/)
    const sign = script(step(release, 'Sign the bundle and check the signer'))
    assert.match(sign, /-storepass:file "\$key_dir\/password"/)
    assert.match(sign, /-keypass:file "\$key_dir\/password"/)
    assert.doesNotMatch(sign, /storepass:env|storepass "|keypass "/)
  })

  test('deletes the key in an always() step, before anything talks to Google', () => {
    const del = step(release, 'Delete the upload key')
    assert.match(del, /\n {8}if: always\(\)\n/)
    assert.ok(release.indexOf('- name: Sign the bundle and check the signer') < release.indexOf('- name: Delete the upload key'))
    assert.ok(release.indexOf('- name: Delete the upload key') < release.indexOf('- uses: google-github-actions/auth@'))
  })

  test('signs in to Google by WIF, with no JSON key, and uploads to the internal track only', () => {
    const google = stepAt(release, '- uses: google-github-actions/auth@')
    assert.match(google, /workload_identity_provider: \$\{\{ steps\.check\.outputs\.wif-provider \}\}/)
    assert.match(google, /service_account: \$\{\{ steps\.check\.outputs\.service-account \}\}/)
    assert.doesNotMatch(code(release), /credentials_json|serviceAccountJsonPlainText|secrets\./)
    const upload = stepAt(release, '- uses: r0adkll/upload-google-play@')
    assert.match(upload, /\n {10}tracks: internal\n {10}status: completed\n/)
    assert.doesNotMatch(upload, /userFraction|track: /)
    // "production" appears only in comments and the summary's text, never as a value a step uses.
    for (const line of release.split('\n').filter((l) => /production/i.test(l))) assert.match(line, /^\s*(#|echo )/, line)
  })

  describe('the run check', () => {
    const body = script(step(release, 'Check the run and the settings'))
    const good = {
      EVENT: 'push',
      REF_TYPE: 'tag',
      REF_NAME: 'v1.4.0',
      REPO: 'CoderizeHQ/sandystreets-app',
      PACKAGE: 'dev.coderize.sandystreets',
      ARTIFACT: 'android-release-aab',
      CERT_SHA256: 'ab:'.repeat(31) + 'ab',
      WIF_PROVIDER: 'projects/123456789/locations/global/workloadIdentityPools/github-play/providers/github',
      SERVICE_ACCOUNT: 'play-upload@coderize-play.iam.gserviceaccount.com',
    }
    const check = (extra = {}) => runScript(body, { env: { ...good, ...extra } })

    test('accepts a version tag push and a manual branch run, and names the game from the repo', () => {
      for (const extra of [{}, { EVENT: 'workflow_dispatch', REF_TYPE: 'branch', REF_NAME: 'feature/capacitor-9' }]) {
        const r = check(extra)
        assert.equal(r.status, 0, r.stdout + r.stderr)
        assert.deepEqual(r.outputs, {
          game: 'sandystreets-app',
          cert: 'AB'.repeat(32),
          'wif-provider': good.WIF_PROVIDER,
          'service-account': good.SERVICE_ACCOUNT,
        })
      }
    })

    test('refuses a pull request, any other event, and a tag that is not vX.Y.Z', () => {
      for (const extra of [
        { EVENT: 'pull_request' },
        { EVENT: 'pull_request_target' },
        { EVENT: 'workflow_run' },
        { EVENT: 'schedule' },
        { REF_NAME: 'v1.4' },
        { REF_NAME: 'release-1' },
        { REF_TYPE: '' },
      ]) {
        const r = check(extra)
        assert.equal(r.status, 1, JSON.stringify(extra))
        assert.deepEqual(r.outputs, {})
      }
    })

    test('refuses another owner, a bad package, artifact, fingerprint, provider or service account', () => {
      for (const extra of [
        { REPO: 'someone/sandystreets-app' },
        { REPO: 'CoderizeHQ/Sandy_Streets' },
        { PACKAGE: 'Dev.Coderize' },
        { PACKAGE: 'sandystreets' },
        { ARTIFACT: '../x' },
        { CERT_SHA256: '' },
        { CERT_SHA256: 'ab'.repeat(31) },
        { CERT_SHA256: 'zz'.repeat(32) },
        { WIF_PROVIDER: '' },
        { WIF_PROVIDER: 'projects/x/locations/global/workloadIdentityPools/pool/providers/github' },
        { SERVICE_ACCOUNT: '' },
        { SERVICE_ACCOUNT: 'play-upload@gmail.com' },
      ]) {
        const r = check(extra)
        assert.equal(r.status, 1, JSON.stringify(extra))
        assert.deepEqual(r.outputs, {})
      }
    })
  })

  describe('signing', () => {
    const body = script(step(release, 'Sign the bundle and check the signer'))
    const PASSWORD = 'correct horse battery staple'
    const CERT = 'C0FFEE'.repeat(10) + 'C0FF'
    const colons = (hex) => hex.match(/../g).join(':')
    // keytool and jarsigner stand-ins: a keystore with STUB_KEYS private keys, a signature that records the signer.
    const bin = {
      keytool: `echo "keytool $*" >> "$CALLS"
if [[ " $* " == *" -list "* ]]; then
  echo "Keystore type: PKCS12"; echo
  for i in $(seq 1 "$STUB_KEYS"); do printf 'Alias name: upload%s\\nCreation date: Jan 1, 2026\\nEntry type: PrivateKeyEntry\\n\\n' "$i"; done
  printf 'Alias name: ca\\nEntry type: trustedCertEntry\\n'
elif [[ " $* " == *" -printcert "* ]]; then
  printf 'Signer #1:\\n\\nCertificate #1:\\nCertificate fingerprints:\\n\\t SHA1: 00\\n\\t SHA256: %s\\n' "$STUB_SIGNER"
fi`,
      jarsigner: `echo "jarsigner $*" >> "$CALLS"
if [[ " $* " == *" -verify "* ]]; then
  for last; do :; done
  if grep -qx signed "$last"; then echo "jar verified."; else echo "jar is unsigned."; fi
else
  while [ $# -gt 0 ]; do [ "$1" = -signedjar ] && echo signed > "$2"; shift; done
fi`,
    }
    // UNSIGNED and the call log are relative to the step's folder, which holds RUNNER_TEMP (temp/).
    const run = ({ keys = 1, signer = colons(CERT), expected = CERT } = {}) =>
      runScript(body, {
        bin,
        setup: ({ dir, temp }) => {
          mkdirSync(join(temp, 'play-key'))
          writeFileSync(join(temp, 'play-key', 'password'), PASSWORD)
          writeFileSync(join(temp, 'play-key', 'upload.p12'), 'keystore')
          mkdirSync(join(temp, 'bundle'))
          writeFileSync(join(temp, 'bundle', 'app-release.aab'), 'unsigned')
          writeFileSync(join(dir, 'calls.log'), '')
        },
        env: {
          UNSIGNED: 'temp/bundle/app-release.aab',
          EXPECTED: expected,
          STUB_KEYS: String(keys),
          STUB_SIGNER: signer,
          CALLS: 'calls.log',
        },
      })

    test('signs with the one private key, verifies, and outputs the signed bundle when the signer matches', () => {
      const r = run()
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.outputs.signed, /\/signed\/app-release-signed\.aab$/)
      assert.match(r.stdout, new RegExp(`signer SHA-256 ${CERT} matches PLAY_UPLOAD_CERT_SHA256`))
      assert.match(r.log, /jarsigner -J-Duser\.language=en -J-Duser\.country=US -storetype PKCS12 -keystore \S+\/play-key\/upload\.p12 -storepass:file \S+\/play-key\/password -keypass:file \S+\/play-key\/password -sigalg SHA256withRSA -digestalg SHA-256 -signedjar \S+app-release-signed\.aab \S+app-release\.aab upload1\n/)
      assert.ok(!r.log.includes(PASSWORD), 'the password is never an argument')
    })

    test('fails on a fingerprint that is not PLAY_UPLOAD_CERT_SHA256, and outputs nothing to upload', () => {
      const r = run({ signer: colons('AB'.repeat(32)) })
      assert.equal(r.status, 1)
      assert.match(r.stdout, /::error::the bundle was signed by certificate SHA-256 (AB){32}, not PLAY_UPLOAD_CERT_SHA256 (C0FFEE){10}C0FF; nothing is uploaded/)
      assert.deepEqual(r.outputs, {})
    })

    test('fails unless the keystore holds exactly one private key', () => {
      for (const keys of [0, 2]) {
        const r = run({ keys })
        assert.equal(r.status, 1, `${keys} keys`)
        assert.match(r.stdout, /expected one private key in the upload keystore/)
        assert.doesNotMatch(r.log, /-signedjar/)
      }
    })
  })

  test('the delete step removes the key folder, and passes when there is none', () => {
    const body = script(step(release, 'Delete the upload key'))
    const bin = { mountpoint: 'exit 1', sudo: 'echo "sudo $*" >> "$RUNNER_TEMP/../sudo.log"; exit 1' }
    const r = runScript(body, {
      bin,
      setup: ({ temp }) => {
        mkdirSync(join(temp, 'play-key'))
        writeFileSync(join(temp, 'play-key', 'password'), 'x')
        writeFileSync(join(temp, 'play-key', 'upload.p12'), 'x')
      },
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(r.exists('play-key'), false)
    assert.equal(runScript(body, { bin }).status, 0)
  })
})
