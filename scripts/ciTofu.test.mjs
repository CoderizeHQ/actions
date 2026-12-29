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

test('the default roots plan aws/live and aws/live-apps at 30 and leave every other root at the default', () => {
  const roots = defaultRoots()
  assert.deepEqual(roots.map((r) => r.root), ['tofu', 'aws/live', 'aws/live-dns', 'aws/live-mail', 'aws/live-apps', 'aws/preview'])
  assert.deepEqual(Object.fromEntries(roots.map((r) => [r.root, r.parallelism])), {
    tofu: undefined,
    'aws/live': 30,
    'aws/live-dns': undefined,
    'aws/live-mail': undefined,
    'aws/live-apps': 30,
    'aws/preview': undefined,
  })
  // aws/live-dns (platform W-4390) is in the live account and refreshes: its import blocks' lookups read live.
  assert.deepEqual(roots.find((r) => r.root === 'aws/live-dns'), { root: 'aws/live-dns', account: '243891826043' })
  // aws/live-mail (platform W-4405) is the same: the live account, the refresh kept, the default parallelism.
  assert.deepEqual(roots.find((r) => r.root === 'aws/live-mail'), { root: 'aws/live-mail', account: '243891826043' })
  // aws/live-apps (platform W-4449) is in the live account and keeps the refresh (its import blocks read live), at 30
  // at a time for its ~460 resources.
  assert.deepEqual(roots.find((r) => r.root === 'aws/live-apps'), { root: 'aws/live-apps', account: '243891826043', parallelism: 30 })
  // Nothing else about the roots moved.
  assert.deepEqual(roots.find((r) => r.root === 'aws/live'), { root: 'aws/live', account: '243891826043', parallelism: 30, refresh: false })
  assert.ok(roots.filter((r) => r.root !== 'aws/live').every((r) => r.refresh === undefined), 'only aws/live skips the refresh')
  assert.ok(roots.every((r) => r.offline === undefined), 'no default root is planned offline')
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
// of any PR's reach). The two steps run as they are, in a root of their own, with a stand-in tofu that records each
// call: first the one that decides whether the plan step gets the run's token, then the plan step.
const script = (step) => {
  const m = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(step)
  assert.ok(m, 'the step has a run script')
  return m[1].replace(/^ {10}/gm, '')
}
const needStep = between(plan, "- name: Does the root need the run's token", '- name: tofu plan')
const planScript = script(planStep)

const planRoot = (tf, { state = [], appToken = '', offline = false, refresh = 'null' } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-tofu-'))
  const slash = (p) => p.replaceAll(path.sep, '/')
  try {
    const root = path.join(dir, 'root')
    const bin = path.join(dir, 'bin')
    const result = path.join(dir, 'plan')
    for (const d of [root, bin, result]) mkdirSync(d)
    writeFileSync(path.join(root, 'main.tf'), tf)
    writeFileSync(path.join(dir, 'state.txt'), state.map((a) => `${a}\n`).join(''))
    writeFileSync(path.join(dir, 'calls.txt'), '')
    writeFileSync(path.join(dir, 'output.txt'), '')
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
    const env = { ...process.env, ROOT: 'tofu', OFFLINE: String(offline) }
    const need = spawnSync('bash', ['-c', script(needStep)], {
      cwd: root,
      env: { ...env, HAS_APP_TOKEN: String(appToken !== ''), GITHUB_OUTPUT: slash(path.join(dir, 'output.txt')) },
      encoding: 'utf8',
    })
    assert.equal(need.status, 0, need.stderr)
    const needs = readFileSync(path.join(dir, 'output.txt'), 'utf8').trim()
    // RUN_TOKEN: ${{ matrix.root.offline != true && steps.run-token.outputs.needs == 'true' && github.token || '' }}
    const r = spawnSync('bash', ['-c', planScript], {
      cwd: root,
      env: {
        ...env,
        PARALLELISM: 'null',
        REFRESH: refresh,
        RESULT_DIR: slash(result),
        RUNNER_TEMP: slash(dir),
        CLOUDFLARE_API_TOKEN: '',
        GITHUB_TOKEN: appToken,
        RUN_TOKEN: !offline && needs === 'needs=true' ? 'run-token' : '',
      },
      encoding: 'utf8',
    })
    const calls = readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n').filter(Boolean)
    const json = JSON.parse(readFileSync(path.join(result, 'result.json'), 'utf8'))
    return { status: r.status, out: r.stdout + r.stderr, needs, calls, result: json }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const github = 'provider "github" {\n  owner = "CoderizeHQ"\n}\n'
const imports = (...to) => to.map((a) => `\n# Adopted as it is.\nimport {\n  to = ${a} # by id\n  id = "x"\n}\n`).join('')

test("without the read App, the github root is planned against its applied state with the run's own token", () => {
  const r = planRoot(github)
  assert.equal(r.status, 0, r.out)
  assert.equal(r.needs, 'needs=true')
  assert.deepEqual(r.calls, [
    'init -input=false -no-color token=run-token',
    'plan -input=false -no-color -lock=false -parallelism=10 -refresh=false token=run-token',
  ])
  assert.equal(r.result.status, 'planned')
  assert.equal(
    r.result.note,
    "against the last applied state; live GitHub settings aren't read; planned with the run's own token, not the read App, so a change to a resource's repository shows as a replace even where it would be an in-place update",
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
  const r = planRoot(tf, { state: ['github_repository.protected["platform"]', 'github_team.newer'] })
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls.map((c) => c.split(' ')[0]), ['init', 'state'])
  assert.equal(r.result.status, 'skipped')
  assert.equal(
    r.result.reason,
    'imports github_repository.protected["neon-backup"], github_team.new, which only the read App could read; the plan apply.yml runs on main shows it before anything is applied',
  )
})

test("a for_each import counts as done once any instance of its resource is in the state, so it can't skip for good", () => {
  const tf = `${github}\nimport {\n  for_each = local.repos\n  to       = github_repository.adopted[each.key]\n  id       = each.value\n}\n`
  const done = planRoot(tf, { state: ['github_repository.adopted["a"]'] })
  assert.equal(done.result.status, 'planned', done.out)
  // Neither a like-named resource nor one of the same name inside a module counts.
  const pending = planRoot(tf, { state: ['github_repository.adopted_other["a"]', 'module.m.github_repository.adopted["a"]'] })
  assert.equal(pending.result.status, 'skipped', pending.out)
  assert.match(pending.result.reason, /^imports github_repository\.adopted\[each\.key\], which only the read App could read/)
})

test("a caller's read App token is used as before: the run's token isn't handed out and the imports aren't checked", () => {
  const r = planRoot(github + imports('github_team.new'), { appToken: 'app-token' })
  assert.equal(r.status, 0, r.out)
  assert.equal(r.needs, 'needs=false')
  assert.deepEqual(r.calls.map((c) => c.split(' ')[0]), ['init', 'plan'])
  assert.ok(r.calls.every((c) => c.endsWith('token=app-token')))
  assert.equal(r.result.note, "against the last applied state; live GitHub settings aren't read")
})

test('an offline github root without the App gets no token at all and is skipped, as before', () => {
  const r = planRoot(github, { offline: true })
  assert.equal(r.needs, 'needs=false')
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(r.calls, [])
  assert.equal(r.result.status, 'skipped')
  assert.equal(r.result.reason, 'needs the PLATFORM_READ_APP_KEY secret and the PLATFORM_READ_APP_CLIENT_ID variable')
})

test("a root without the github provider never has the run's token in its plan step", () => {
  const r = planRoot('provider "aws" {}\n')
  assert.equal(r.needs, 'needs=false')
  assert.equal(r.status, 0, r.out)
  assert.ok(r.calls.every((c) => c.endsWith('token=none')), r.calls.join('\n'))
})

test("the run's token reaches only the github root's plan step, and can read contents and write nothing", () => {
  assert.match(
    planStep,
    /\n {10}RUN_TOKEN: \$\{\{ matrix\.root\.offline != true && steps\.run-token\.outputs\.needs == 'true' && github\.token \|\| '' \}\}\n/,
  )
  // The step that decides reads OFFLINE from the job's env, which both steps share.
  assert.match(plan, /\n {4}env:\n(?: {6}.*\n)*? {6}OFFLINE: \$\{\{ matrix\.root\.offline == true \}\}\n/)
  assert.equal(plan.match(/github\.token/g).length, 1, 'the plan job names the run token there alone')
  // The job's own permissions, whatever the caller grants: contents read, and the OIDC token for AWS.
  const perms = /\n {4}permissions:\n((?: {6}[\w-]+: \w+\n)+)/.exec(plan)
  assert.ok(perms, 'the plan job sets its own permissions')
  assert.deepEqual(perms[1].trim().split('\n').map((l) => l.trim()), ['contents: read', 'id-token: write'])
})

test('platform-checks passes no read App key', () => {
  const checks = readFileSync(new URL('../.github/workflows/platform-checks.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(checks, /PLATFORM_READ_APP_KEY:/)
  assert.doesNotMatch(checks, /^ +secrets: inherit/m)
})

// B327 (2026-12-16): a root with "refresh":false is planned against its last applied state, so aws/live's PR plan
// doesn't re-read about 1,700 resources; anything but true, false or a missing key fails the plan.
const plain = 'terraform {\n}\n'
test('a root with refresh false plans with -refresh=false and says so; true or a missing key refreshes', () => {
  const off = planRoot(plain, { refresh: 'false' })
  assert.equal(off.status, 0, off.out)
  assert.deepEqual(off.calls, ['init -input=false -no-color token=none', 'plan -input=false -no-color -lock=false -parallelism=10 -refresh=false token=none'])
  assert.equal(off.result.note, "against the last applied state; live settings aren't re-read on a PR, and drift shows in apply.yml's plan on every merge")
  for (const rendered of ['true', 'null']) {
    const on = planRoot(plain, { refresh: rendered })
    assert.equal(on.status, 0, on.out)
    assert.deepEqual(on.calls, ['init -input=false -no-color token=none', 'plan -input=false -no-color -lock=false -parallelism=10 token=none'])
  }
})
test('a set but bad refresh fails the plan instead of quietly refreshing', () => {
  // The step stops before init, so it is run on its own here: no tofu call and no result file.
  for (const bad of ['"false"', '0', 'no', '[false]']) {
    const r = spawnSync('bash', ['-c', planScript], {
      cwd: tmpdir(),
      env: { ...process.env, ROOT: 'tofu', OFFLINE: 'false', PARALLELISM: 'null', REFRESH: bad, CLOUDFLARE_API_TOKEN: '', GITHUB_TOKEN: '', RUN_TOKEN: '', RESULT_DIR: tmpdir(), RUNNER_TEMP: '/nonexistent' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1, `${bad} fails`)
    assert.match(r.stdout, /::error::tofu: refresh must be true or false/)
  }
})

// A root listed before the checked-out commit has its directory (aws/live-dns in the default list before platform's
// main has it, W-4393) is skipped by validate and by plan, with a notice, instead of failing every other platform PR.
const check = between(wf, '\n  check:', '\n  select:')
const validateScript = script(between(check, '- name: tofu validate', '- name: Setup Node'))
const presentStep = between(plan, '- name: Is the root in this commit', '# Two named profiles')

const workspace = (dirs) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-tofu-ws-'))
  const bin = path.join(dir, '.bin')
  mkdirSync(bin)
  for (const d of dirs) mkdirSync(path.join(dir, d), { recursive: true })
  writeFileSync(path.join(dir, 'calls.txt'), '')
  writeFileSync(
    path.join(bin, 'tofu'),
    ['#!/usr/bin/env bash', `echo "$(basename "$(dirname "$PWD")")/$(basename "$PWD") $1" >> "${dir.replaceAll(path.sep, '/')}/calls.txt"`, ''].join('\n'),
    { mode: 0o755 },
  )
  return { dir, bin, calls: () => readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n').filter(Boolean) }
}

test('validate skips a root whose directory is missing, with a notice, and validates the rest', () => {
  const ws = workspace(['aws/live', 'aws/preview'])
  try {
    const roots = JSON.stringify([{ root: 'aws/live' }, { root: 'aws/live-dns' }, { root: 'aws/preview' }])
    const r = spawnSync('bash', ['-c', validateScript], {
      cwd: ws.dir,
      env: { ...process.env, ROOTS: roots, PATH: `${ws.bin}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /::notice::aws\/live-dns: validate skipped: not in this commit/)
    assert.deepEqual(ws.calls(), ['aws/live init', 'aws/live validate', 'aws/preview init', 'aws/preview validate'])
  } finally {
    rmSync(ws.dir, { recursive: true, force: true })
  }
})

test('validate still fails when a root that is there fails', () => {
  const ws = workspace(['aws/live'])
  try {
    writeFileSync(path.join(ws.bin, 'tofu'), '#!/usr/bin/env bash\n[ "$1" = validate ] && exit 1\nexit 0\n', { mode: 0o755 })
    const r = spawnSync('bash', ['-c', validateScript], {
      cwd: ws.dir,
      env: { ...process.env, ROOTS: JSON.stringify([{ root: 'aws/live' }, { root: 'aws/live-dns' }]), PATH: `${ws.bin}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
  } finally {
    rmSync(ws.dir, { recursive: true, force: true })
  }
})

const present = (dirs, root) => {
  const ws = workspace(dirs)
  try {
    const result = path.join(ws.dir, 'plan')
    mkdirSync(result)
    const started = JSON.stringify({ root, status: 'failed' })
    writeFileSync(path.join(result, 'result.json'), started)
    const out = path.join(ws.dir, 'output.txt')
    writeFileSync(out, '')
    const r = spawnSync('bash', ['-c', script(presentStep)], {
      cwd: ws.dir,
      env: { ...process.env, ROOT: root, RESULT_DIR: result.replaceAll(path.sep, '/'), GITHUB_OUTPUT: out.replaceAll(path.sep, '/') },
      encoding: 'utf8',
    })
    return {
      status: r.status,
      out: r.stdout + r.stderr,
      output: readFileSync(out, 'utf8').trim(),
      result: JSON.parse(readFileSync(path.join(result, 'result.json'), 'utf8')),
    }
  } finally {
    rmSync(ws.dir, { recursive: true, force: true })
  }
}

test('a root not in this commit is skipped by plan with a notice and a skipped result', () => {
  const r = present(['aws/live'], 'aws/live-dns')
  assert.equal(r.status, 0, r.out)
  assert.equal(r.output, 'present=false')
  assert.match(r.out, /::notice::aws\/live-dns: plan skipped: not in this commit/)
  assert.deepEqual(r.result, { root: 'aws/live-dns', status: 'skipped', reason: 'not in this commit' })
})

test('a root that is in this commit goes on to plan, its started result untouched', () => {
  const r = present(['aws/live-dns'], 'aws/live-dns')
  assert.equal(r.status, 0, r.out)
  assert.equal(r.output, 'present=true')
  assert.deepEqual(r.result, { root: 'aws/live-dns', status: 'failed' })
})

test('every plan step after the check waits on it, and the upload still runs for a skipped root', () => {
  const gate = "steps.present.outputs.present == 'true'"
  const after = between(plan, '# Two named profiles', '- uses: actions/upload-artifact')
  const steps = after.split(/\n {6}- /).slice(1)
  assert.equal(steps.length, 6, 'two AWS profiles, tofu, the read App, the run token and the plan')
  for (const step of steps) assert.match(step, new RegExp(`\\n {8}if: ${gate.replace(/[.()]/g, '\\$&')}( && |\\n)`), step.split('\n')[0])
  // The check comes after the result is started and the repo checked out, and before anything reads the root.
  assert.ok(plan.indexOf('- name: Start the result') < plan.indexOf('- name: Is the root in this commit'))
  assert.ok(plan.indexOf('persist-credentials: false') < plan.indexOf('- name: Is the root in this commit'))
  assert.match(plan.slice(plan.indexOf('- uses: actions/upload-artifact')), /\n {8}if: \$\{\{ !cancelled\(\) \}\}\n/)
})
