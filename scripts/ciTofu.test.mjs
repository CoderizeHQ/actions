import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

// ci-tofu.yml's plan parallelism: aws/live's PR plan runs 30 at a time, as its apply.yml plan does (platform #375),
// and every other root keeps OpenTofu's default of 10.

const wf = readFileSync(new URL('../.github/workflows/ci-tofu.yml', import.meta.url), 'utf8')

// The text between two markers, each of which must be there once, so a reworded step fails here instead of quietly
// testing a different slice.
const between = (text, start, end) => {
  for (const marker of [start, end]) assert.equal(text.split(marker).length, 2, `one '${marker.trim()}' in the slice`)
  assert.ok(text.indexOf(start) < text.indexOf(end), `'${start.trim()}' comes before '${end.trim()}'`)
  return text.slice(text.indexOf(start), text.indexOf(end))
}

const plan = between(wf, '\n  plan:', '\n  comment:')
const planStep = between(plan, '- name: tofu plan', '- uses: actions/upload-artifact')
const guard = between(planStep, 'if [ "$PARALLELISM" = null ]', '# A read-only App')

const defaultRoots = () => {
  const m = /\n      roots:\n        description: .+\n        type: string\n        default: '(.+)'\n/.exec(wf)
  assert.ok(m, 'roots has a JSON default')
  return JSON.parse(m[1])
}

test('the default roots plan aws/live at 30 and leave every other root at the default', () => {
  const roots = defaultRoots()
  assert.deepEqual(roots.map((r) => r.root), ['tofu', 'aws/live', 'aws/preview', 'cloudflare/ai'])
  assert.deepEqual(Object.fromEntries(roots.map((r) => [r.root, r.parallelism])), {
    tofu: undefined,
    'aws/live': 30,
    'aws/preview': undefined,
    'cloudflare/ai': undefined,
  })
  // Nothing else about the roots moved.
  assert.deepEqual(roots.find((r) => r.root === 'aws/live'), { root: 'aws/live', account: '243891826043', parallelism: 30 })
  assert.equal(roots.find((r) => r.root === 'cloudflare/ai').offline, true)
})

test('the job gets the root\'s parallelism as JSON, with no default in the expression, and the plan alone uses it', () => {
  // toJSON keeps a missing key ("null") apart from a falsy one: `|| 10` would turn a configured 0, false or "" into 10.
  assert.match(plan, /\n      PARALLELISM: \$\{\{ toJSON\(matrix\.root\.parallelism\) \}\}\n/)
  assert.doesNotMatch(wf, /matrix\.root\.parallelism \|\|/)
  assert.match(planStep, /"\$RUNNER_TEMP\/bin\/tofu" plan -input=false -no-color -lock=false -parallelism="\$PARALLELISM" "\$\{refresh\[@\]\}"/)
  assert.doesNotMatch(between(planStep, 'tofu" init', 'tofu" plan'), /parallelism/)
  assert.equal(wf.match(/-parallelism=/g).length, 1, 'only the plan job passes -parallelism')
})

// What `toJSON(matrix.root.parallelism)` renders for a root's value, run through the step's own guard.
const run = (rendered) =>
  spawnSync('bash', ['-c', `${guard}\necho "parallelism=$PARALLELISM"`], {
    env: { ...process.env, ROOT: 'aws/live', PARALLELISM: rendered },
    encoding: 'utf8',
  })

test('the parallelism is checked before init: a missing key plans at 10, a whole number from 1 to 50 as given', () => {
  assert.ok(planStep.indexOf('if [ "$PARALLELISM" = null ]') < planStep.indexOf('tofu" init'))
  for (const [rendered, used] of [['null', '10'], ['1', '1'], ['10', '10'], ['30', '30'], ['50', '50']]) {
    const r = run(rendered)
    assert.equal(r.status, 0, `${rendered} passes`)
    assert.equal(r.stdout.trim(), `parallelism=${used}`)
  }
})

test('a set but bad parallelism fails the plan instead of quietly running at 10', () => {
  // 0, false, "" and "30" are what JSON values like 0, false, "" and "30" render as through toJSON.
  for (const bad of ['0', 'false', '""', '"30"', '51', '99', '100', '030', '-1', '30.5', '1e1', '', 'ten', '30 -refresh=false', '[30]']) {
    const r = run(bad)
    assert.equal(r.status, 1, `${bad} fails`)
    assert.match(r.stdout, /::error::aws\/live: parallelism must be a whole number from 1 to 50/)
    assert.doesNotMatch(r.stdout, /parallelism=/)
  }
})

// The github root without the read App (platform C3116: its key lives only in platform's main-only environments, out
// of any PR's reach). The plan step runs as it is, in a root of its own, with a stand-in tofu that records each call.
const planScript = (() => {
  const m = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(planStep)
  assert.ok(m, 'the plan step has a run script')
  return m[1].replace(/^ {10}/gm, '')
})()

const planRoot = (tf, { state = [], appToken = '', offline = false } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-tofu-'))
  const slash = (p) => p.replaceAll(path.sep, '/')
  try {
    const root = path.join(dir, 'root')
    const bin = path.join(dir, 'bin')
    const result = path.join(dir, 'plan')
    for (const d of [root, bin, result]) mkdirSync(d)
    writeFileSync(path.join(root, 'main.tf'), tf)
    writeFileSync(path.join(dir, 'state.txt'), state.map((a) => `${a}\n`).join(''))
    writeFileSync(
      path.join(bin, 'tofu'),
      [
        '#!/usr/bin/env bash',
        `echo "$* token=\${GITHUB_TOKEN:-none}" >> "${slash(dir)}/calls.txt"`,
        `if [ "$1" = state ]; then cat "${slash(dir)}/state.txt"; fi`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const r = spawnSync('bash', ['-c', planScript], {
      cwd: root,
      env: {
        ...process.env,
        ROOT: 'tofu',
        OFFLINE: String(offline),
        PARALLELISM: 'null',
        RESULT_DIR: slash(result),
        RUNNER_TEMP: slash(dir),
        CLOUDFLARE_API_TOKEN: '',
        GITHUB_TOKEN: appToken,
        RUN_TOKEN: 'run-token',
      },
      encoding: 'utf8',
    })
    const calls = readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n')
    const json = JSON.parse(readFileSync(path.join(result, 'result.json'), 'utf8'))
    return { status: r.status, out: r.stdout + r.stderr, calls, result: json }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const github = 'provider "github" {\n  owner = "CoderizeHQ"\n}\n'
const imports = (...to) => to.map((a) => `\n# Adopted as it is.\nimport {\n  to = ${a} # by id\n  id = "x"\n}\n`).join('')

test("without the read App, the github root is planned against its applied state with the run's own token", () => {
  const r = planRoot(github)
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls, [
    'init -input=false -no-color token=run-token',
    'plan -input=false -no-color -lock=false -parallelism=10 -refresh=false token=run-token',
  ])
  assert.equal(r.result.status, 'planned')
  assert.equal(
    r.result.note,
    "against the last applied state; live GitHub settings aren't read; planned with the run's own token, not the read App",
  )
})

test('imports already in the state change nothing: the plan runs', () => {
  const addr = ['github_repository.protected["platform"]', 'github_organization_settings.this']
  const r = planRoot(github + imports(...addr), { state: [...addr, 'github_team.hub'] })
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls.map((c) => c.split(' ')[0]), ['init', 'state', 'plan'])
  assert.equal(r.result.status, 'planned')
})

test('an import not yet in the state skips the plan, naming it, instead of failing on a read the token cannot make', () => {
  const tf = github + imports('github_repository.protected["platform"]', 'github_repository.protected["neon-backup"]', 'github_team.new')
  const r = planRoot(tf, { state: ['github_repository.protected["platform"]'] })
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls.map((c) => c.split(' ')[0]), ['init', 'state'])
  assert.equal(r.result.status, 'skipped')
  assert.equal(
    r.result.reason,
    'imports github_repository.protected["neon-backup"], github_team.new, which only the read App could read; the plan apply.yml runs on main shows it before anything is applied',
  )
})

test("a caller's read App token is used as before, and the imports aren't checked", () => {
  const r = planRoot(github + imports('github_team.new'), { appToken: 'app-token' })
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls.map((c) => c.split(' ')[0]), ['init', 'plan'])
  assert.ok(r.calls.every((c) => c.endsWith('token=app-token')))
  assert.equal(r.result.note, "against the last applied state; live GitHub settings aren't read")
})

test('an offline github root gets no token at all, not even the run\'s', () => {
  const r = planRoot(github, { offline: true })
  assert.equal(r.status, 0, r.out)
  assert.ok(r.calls.every((c) => c.endsWith('token=none')), r.calls.join('\n'))
})

test('the plan job is handed the run token, and platform-checks passes no read App key', () => {
  assert.match(planStep, /\n {10}RUN_TOKEN: \$\{\{ github\.token \}\}\n/)
  const checks = readFileSync(new URL('../.github/workflows/platform-checks.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(checks, /PLATFORM_READ_APP_KEY:/)
  assert.doesNotMatch(checks, /^ +secrets: inherit/m)
})
