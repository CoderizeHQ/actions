import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { checkReleaseTag, releaseImageTag, tagAppRelease } from './tagAppRelease.mjs'

const commit = 'a1'.repeat(20)
const repo = 'coderizehq-app-work-ledger'

// A fake of the release role's ECR calls: the tags ECR has (from the `imageAfter`th look, for an image still
// building), each with its digest.
function fakeAws({ tags = { [`${commit}-amd64`]: 'sha256:amd' }, imageAfter = 0 } = {}) {
  const tagged = []
  const have = { ...tags }
  let looks = 0
  return {
    tagged,
    get looks() {
      return looks
    },
    hasTag: async (r, tag) => looks++ >= imageAfter && r === repo && Object.hasOwn(have, tag),
    addTag: async (r, from, tag) => {
      if (!Object.hasOwn(have, from)) throw new Error(`${r}:${from} is gone from ECR`)
      if (Object.hasOwn(have, tag)) return false
      have[tag] = have[from]
      tagged.push([r, from, tag])
      return true
    },
    digest: async (r, tag) => have[tag] ?? null,
  }
}

const run = (aws, extra = {}) => tagAppRelease({ aws, app: 'work-ledger', commit, version: 'v1.4.0', wait: async () => {}, log: () => {}, ...extra })

test('a release tag names the commit amd64 image vX.Y.Z-amd64', () => {
  assert.equal(releaseImageTag('v1.4.0'), 'v1.4.0-amd64')
  assert.equal(releaseImageTag('v0.1.12'), 'v0.1.12-amd64')
  assert.equal(checkReleaseTag('v10.0.3'), 'v10.0.3')
  for (const bad of ['', undefined, '1.4.0', 'v1.4', 'v1.4.0-rc.1', 'v01.4.0', 'v1.4.0-amd64', 'main', 'release-v1.4.0', 'v1.4.0\n']) {
    assert.throws(() => releaseImageTag(bad), /isn't a release tag/, String(bad))
  }
})

test('tags the commit <sha>-amd64 image vX.Y.Z-amd64 in the app own repository', async () => {
  const aws = fakeAws()
  assert.deepEqual(await run(aws), { tag: 'v1.4.0-amd64', tagged: true })
  assert.deepEqual(aws.tagged, [[repo, `${commit}-amd64`, 'v1.4.0-amd64']])
})

test('never tags the arm64 <sha> image: without <sha>-amd64 it waits, then fails', async () => {
  const aws = fakeAws({ tags: { [commit]: 'sha256:arm' } })
  await assert.rejects(run(aws, { maxImageChecks: 3 }), new RegExp(`^Error: no image for ${commit}-amd64 in ${repo}: has build-app-image finished`))
  assert.deepEqual(aws.tagged, [])
})

test('waits for an amd64 image build-app-image is still pushing, then tags it', async () => {
  const lines = []
  const waits = []
  const aws = fakeAws({ imageAfter: 2 })
  await run(aws, { log: (l) => lines.push(l), wait: async (ms) => waits.push(ms) })
  assert.equal(lines.filter((l) => l === `waiting for the image of ${commit}-amd64 (build-app-image on main)`).length, 2)
  assert.deepEqual(waits, [20_000, 20_000])
  assert.equal(aws.tagged.length, 1)
})

test('waits at most 15 minutes, and stops early when the build on main ended without the amd64 image', async () => {
  const waits = []
  await assert.rejects(run(fakeAws({ tags: {} }), { wait: async (ms) => waits.push(ms) }), /has build-app-image finished on main/)
  assert.equal(waits.reduce((a, b) => a + b, 0), 15 * 60_000)

  const states = [{ state: 'running' }, { state: 'done', conclusion: 'success' }]
  let asked = 0
  const aws = fakeAws({ tags: { [commit]: 'sha256:arm' } })
  await assert.rejects(run(aws, { imageBuild: async () => states[asked++] }), /ended success without pushing it/)
  assert.equal(asked, 2)
  assert.deepEqual(aws.tagged, [])
})

test('a re-run keeps the first tag (tags are immutable)', async () => {
  const lines = []
  const aws = fakeAws({ tags: { [`${commit}-amd64`]: 'sha256:amd', 'v1.4.0-amd64': 'sha256:amd' } })
  assert.deepEqual(await run(aws, { log: (l) => lines.push(l) }), { tag: 'v1.4.0-amd64', tagged: false })
  assert.deepEqual(aws.tagged, [])
  assert.deepEqual(lines, [`v1.4.0-amd64 was already tagged on ${commit}-amd64; kept it`])
})

test('a release tag already on another image is kept, with a warning', async () => {
  const lines = []
  const aws = fakeAws({ tags: { [`${commit}-amd64`]: 'sha256:new', 'v1.4.0-amd64': 'sha256:old' } })
  assert.deepEqual(await run(aws, { log: (l) => lines.push(l) }), { tag: 'v1.4.0-amd64', tagged: false })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^::warning::v1\.4\.0-amd64 was already in ECR on sha256:old, not .*-amd64 \(sha256:new\); kept it/)
})

test('refuses a bad app, commit or version before looking at ECR', async () => {
  for (const extra of [{ app: 'Work_Ledger' }, { commit: 'v1.4.0' }, { version: 'main' }]) {
    const aws = fakeAws()
    await assert.rejects(run(aws, extra))
    assert.equal(aws.looks, 0)
  }
})

// The workflow: a release tag in the release environment, its own role from `app`, and no deploy.
const wf = readFileSync(new URL('../.github/workflows/tag-app-release.yml', import.meta.url), 'utf8')

test('tag-app-release.yml runs in the release environment as coderizehq-app-release-<app>, and deploys nothing', () => {
  assert.match(wf, /\n    environment: release\n/)
  assert.deepEqual(wf.match(/role-to-assume: .*/g), ['role-to-assume: arn:aws:iam::243891826043:role/coderizehq-app-release-${{ inputs.app }}'])
  assert.match(wf, /\n        run: node actions\/scripts\/tagAppRelease\.mjs\n/)
  assert.doesNotMatch(wf, /deployApp|deploy-app\.yml@|coderizehq-app-deploy-|ssm|SendCommand/i)
  // Only the app name is an input; the version and commit come from the run's own ref.
  assert.deepEqual([...wf.matchAll(/\$\{\{ inputs\.([a-z-]+) \}\}/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i), ['app'])
  assert.match(wf, /\n          VERSION: \$\{\{ github\.ref_name \}\}\n/)
  assert.match(wf, /\n          COMMIT: \$\{\{ github\.sha \}\}\n/)
})

test('tag-app-release.yml checks the tag before the credentials, and pins every third-party action by SHA', () => {
  assert.ok(wf.indexOf('- name: Check the app name and the tag') < wf.indexOf('configure-aws-credentials'))
  const uses = wf.match(/^ +(?:- )?uses: [^\n]+/gm)
  assert.equal(uses.length, 3)
  for (const u of uses) assert.match(u, /uses: [a-z-]+\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  // Inputs and the ref reach the shell through env only, never spliced into a script.
  const scripts = [...wf.matchAll(/\n( +)run: \|\n((?:\1 {2}.*\n|\n)+)/g)].map((m) => m[2])
  assert.equal(scripts.length, 2)
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/)
})
