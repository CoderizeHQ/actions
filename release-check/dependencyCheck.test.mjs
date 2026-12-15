import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  decideDependencyRun,
  inertPrProblems,
  isMinorOrPatch,
  lockfileChanges,
  packageManagerProblems,
  PLATFORM_ID,
  platformSyncProblems,
  RENOVATE_ID,
  WEB_FLOW_ID,
} from './dependencyCheck.mjs'

const lockPatch = [
  '@@ -100,7 +100,7 @@ packages:',
  "-  '@astrojs/sitemap@3.7.3':",
  "+  '@astrojs/sitemap@3.7.4':",
  '-    resolution: {integrity: sha512-old}',
  '+    resolution: {integrity: sha512-new}',
  '-  astro@7.2.9(@types/node@24.1.0):',
  '+  astro@7.3.0(@types/node@24.1.0):',
  '   zod@4.1.0:',
].join('\n')

const pr = (over = {}) => ({
  number: 7,
  merged: true,
  mergeSha: 'c1',
  baseRef: 'main',
  authorId: RENOVATE_ID,
  headRef: 'renovate/astro-monorepo',
  files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: lockPatch }],
  commits: [{ authorId: RENOVATE_ID, verified: true }],
  checks: [
    { name: 'ci / ci-site', status: 'completed', conclusion: 'success' },
    { name: 'review', status: 'completed', conclusion: 'skipped' },
  ],
  statusState: 'pending',
  statusCount: 0,
  ...over,
})

const facts = (over = {}) => ({
  base: { sha: 'b0', tag: 'v1.2.0' },
  head: 'c1',
  compareStatus: 'ahead',
  commits: [{ sha: 'c1', pr: pr() }],
  ...over,
})

test('minor and patch updates pass; majors, 0.x minors and odd versions do not', () => {
  assert.equal(isMinorOrPatch('1.2.3', '1.2.4'), true)
  assert.equal(isMinorOrPatch('1.2.3', '1.9.0'), true)
  assert.equal(isMinorOrPatch('1.2.3', '2.0.0'), false)
  assert.equal(isMinorOrPatch('0.4.1', '0.4.9'), true)
  assert.equal(isMinorOrPatch('0.4.1', '0.5.0'), false)
  assert.equal(isMinorOrPatch('1.2.3', '1.3.0-beta.1'), false)
})

test('the lockfile diff is read for version moves', () => {
  const { problems, bumps } = lockfileChanges(lockPatch)
  assert.deepEqual(problems, [])
  assert.deepEqual(bumps.map((b) => `${b.name} ${b.to}`), ['@astrojs/sitemap 3.7.4', 'astro 7.3.0'])
})

test('a major bump, a non-registry source or a missing diff is a problem', () => {
  assert.match(lockfileChanges('-  astro@7.2.9:\n+  astro@8.0.0:').problems[0], /not a minor or patch/)
  assert.match(lockfileChanges('+  evil@1.0.0:\n+    resolution: {tarball: https://evil.example/e.tgz}').problems[0], /not from the npm registry/)
  assert.match(lockfileChanges(undefined).problems[0], /too large/)
  assert.deepEqual(lockfileChanges('+  brand-new@1.0.0:\n+    resolution: {integrity: sha512-x}').problems, [], 'a new transitive package is fine')
})

test('an injected workspace package is not a download, but any other folder still is', () => {
  const injected = [
    "+  '@acme/portal@file:apps/portal':",
    '+    resolution: {directory: apps/portal, type: directory}',
    "+  '@acme/portal@file:apps/portal(react@19.3.1)':",
    '-        version: link:../portal',
    '+        version: file:apps/portal(react@19.3.1)',
  ].join('\n')
  assert.deepEqual(lockfileChanges(injected), { problems: [], bumps: [] })
  for (const line of [
    '+    resolution: {directory: ../outside, type: directory}',
    '+    resolution: {directory: /etc, type: directory}',
    '+    resolution: {directory: apps/portal, type: directory, integrity: sha512-x}',
    '+    resolution: {tarball: file:apps/portal.tgz}',
  ])
    assert.match(lockfileChanges(line).problems[0] ?? '', /not from the npm registry/, line)
})

test('a gap of passing Renovate lockfile PRs is released', () => {
  assert.deepEqual(decideDependencyRun(facts()), { ok: true, nothing: false, reasons: [], prs: [7] })
})

test('nothing since the last release publishes nothing', () => {
  assert.deepEqual(decideDependencyRun(facts({ compareStatus: 'identical', commits: [] })), { ok: true, nothing: true, reasons: [], prs: [] })
})

test('with no earlier version release, or main not ahead of it, the run is refused', () => {
  assert.equal(decideDependencyRun(facts({ base: null })).ok, false)
  assert.equal(decideDependencyRun(facts({ compareStatus: 'diverged' })).ok, false)
})

test('one non-Renovate commit in the gap leaves the release for James', () => {
  const r = decideDependencyRun(facts({ commits: [{ sha: 'c0', pr: pr({ mergeSha: 'c0' }) }, { sha: 'c1', pr: pr({ number: 8, authorId: 74272118 }) }] }))
  assert.equal(r.ok, false)
  assert.match(r.reasons.join(' '), /#8 is not Renovate's and changes pnpm-lock\.yaml/)
})

test('a direct push, another branch, extra files, unverified commits or a failed check are each refused', () => {
  const refuse = (over, re) => {
    const r = decideDependencyRun(facts({ commits: [{ sha: 'c1', pr: over === null ? null : pr(over) }] }))
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), re)
  }
  refuse(null, /not the merge of a pull request/)
  refuse({ headRef: 'feature/sneaky' }, /renovate\/ branch/)
  refuse({ files: [...pr().files, { name: 'package.json', status: 'modified', patch: '' }] }, /package.json could not be read/)
  refuse({ files: [...pr().files, { name: 'README.md', status: 'modified', patch: '' }] }, /more than pnpm-lock/)
  refuse({ commits: [{ authorId: RENOVATE_ID, verified: false }] }, /verified/)
  refuse({ commits: [{ authorId: RENOVATE_ID, verified: true }, { authorId: 1, verified: true }] }, /verified/)
  refuse({ checks: [{ name: 'ci / ci-site', status: 'completed', conclusion: 'failure' }] }, /ci-site is failure/)
  refuse({ checks: [{ name: 'ci / ci-site', status: 'in_progress', conclusion: null }] }, /in_progress/)
  refuse({ checks: [] }, /no checks/)
  refuse({ statusCount: 1, statusState: 'failure' }, /commit status/)
  refuse({ baseRef: 'develop' }, /not merged into main/)
  refuse({ files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: '-  astro@7.2.9:\n+  astro@8.0.0:' }] }, /not a minor or patch/)
})

// Platform's file sync: as the platform App writes it straight to main (loadtimecheck-com-web 1241ded, 2026-11-16).
const sync = (over = {}) => ({
  pusherId: PLATFORM_ID,
  authorId: PLATFORM_ID,
  committerId: WEB_FLOW_ID,
  verified: true,
  parents: 1,
  files: [{ name: 'renovate.json', status: 'modified' }],
  filesComplete: true,
  ...over,
})

test("platform's file sync in the gap doesn't stop a dependency release", () => {
  const r = decideDependencyRun(
    facts({
      commits: [
        { sha: 's1', pr: null, commit: sync() },
        { sha: 's2', pr: null, commit: sync({ files: [{ name: '.github/CODEOWNERS', status: 'modified' }] }) },
        { sha: 'c1', pr: pr() },
      ],
    }),
  )
  assert.deepEqual(r.reasons, [])
  assert.equal(r.ok, true)
})

test('a direct commit is refused unless it is exactly a platform sync of the files platform manages', () => {
  const refuse = (commit, re) => {
    const r = decideDependencyRun(facts({ commits: [{ sha: 's1', pr: null, commit }] }))
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), re)
  }
  refuse(sync({ files: [{ name: 'src/pages/index.astro', status: 'modified' }] }), /changes src\/pages\/index.astro/)
  refuse(sync({ files: [{ name: 'renovate.json', status: 'modified' }, { name: 'package.json', status: 'modified' }] }), /changes package.json/)
  refuse(sync({ authorId: 74272118 }), /not written by the platform App/)
  refuse(sync({ pusherId: 74272118 }), /platform App pushing it/)
  refuse(sync({ pusherId: null }), /platform App pushing it/)
  refuse(sync({ committerId: PLATFORM_ID }), /GitHub made and signed/)
  refuse(sync({ verified: false }), /GitHub made and signed/)
  refuse(sync({ parents: 2 }), /merge commit/)
  refuse(sync({ files: [], filesComplete: true }), /could not all be listed/)
  refuse(sync({ filesComplete: false }), /could not all be listed/)
  refuse(undefined, /could not be read/)
  refuse(sync({ files: [{ name: 'renovate.json', status: 'renamed', previous: 'src/config/site.js' }] }), /renames src\/config\/site\.js/)
})

test('the files platform syncs are never build inputs', () => {
  assert.deepEqual(platformSyncProblems(sync({ files: [{ name: '.github/CODEOWNERS', status: 'modified' }] })), [])
  assert.deepEqual(platformSyncProblems(sync({ files: [{ name: 'renovate.json', status: 'added' }] })), [])
  // The workflows decide how a commit is built and released, so a sync of either waits for James.
  for (const name of ['.github/workflows/deploy-preview.yml', '.github/workflows/release.yml']) {
    assert.match(platformSyncProblems(sync({ files: [{ name, status: 'modified' }] })).join(' '), /only James may release/)
  }
  assert.match(platformSyncProblems(sync({ files: [{ name: 'package.json5', status: 'modified' }] })).join(' '), /only James/)
})

test('a gap of platform syncs alone publishes nothing', () => {
  const r = decideDependencyRun(facts({ commits: [{ sha: 's1', pr: null, commit: sync() }] }))
  assert.deepEqual(r, { ok: true, nothing: true, reasons: [], prs: [] })
})

const pkgJson = (packageManager, extra = {}) =>
  JSON.stringify({ name: 'loadtimecheck-com-web', private: true, packageManager, engines: { node: '>=24' }, ...extra }, null, 2)

test("a Renovate pnpm update that moves package.json's packageManager line is released", () => {
  const r = decideDependencyRun(
    facts({
      commits: [
        {
          sha: 'c1',
          pr: pr({
            headRef: 'renovate/pnpm-12.x',
            files: [...pr().files, { name: 'package.json', status: 'modified', patch: '' }],
            packageJson: { before: pkgJson('pnpm@12.15.0'), after: pkgJson('pnpm@12.20.0') },
          }),
        },
      ],
    }),
  )
  assert.deepEqual(r.reasons, [])
  assert.equal(r.ok, true)
})

test('package.json may change only its packageManager line, and only to a minor or patch pnpm', () => {
  assert.deepEqual(packageManagerProblems(pkgJson('pnpm@12.15.0'), pkgJson('pnpm@12.20.0+sha512.abc123')), [])
  assert.match(packageManagerProblems(pkgJson('pnpm@12.15.0'), pkgJson('pnpm@12.20.0', { scripts: { build: 'x' } })).join(' '), /more than packageManager/)
  assert.match(packageManagerProblems(pkgJson('pnpm@12.15.0'), pkgJson('pnpm@13.0.0')).join(' '), /not a minor or patch/)
  assert.match(packageManagerProblems(pkgJson('pnpm@12.15.0'), pkgJson('pnpm@12.15.0')).join(' '), /not a minor or patch/)
  assert.match(packageManagerProblems(pkgJson('pnpm@12.20.0'), pkgJson('pnpm@12.15.0')).join(' '), /not a minor or patch/)
  assert.match(packageManagerProblems(pkgJson('pnpm@12.20.1'), pkgJson('pnpm@12.20.0')).join(' '), /not a minor or patch/)
  assert.match(packageManagerProblems(pkgJson('pnpm@12.15.0'), pkgJson('yarn@4.1.0')).join(' '), /not a pnpm release/)
  assert.match(packageManagerProblems('{', pkgJson('pnpm@12.20.0')).join(' '), /could not be read/)
})

// A PR that cannot change the built site: coderize-com-web #33 (2026-12-14), the fleet's make-image cleanup, merged by
// the bot from a box branch.
const BOT_ID = 250000001
const sitePkg = (scripts, extra = {}) =>
  JSON.stringify({ name: 'coderize-com-web', private: true, type: 'module', scripts, dependencies: { astro: '^7.3.0' }, ...extra }, null, 2)
const scripts = { build: 'astro build', dev: 'astro dev', 'make-image': 'node scripts/makeImage.js', test: 'node --test' }
const without = (from, key) => Object.fromEntries(Object.entries(from).filter(([k]) => k !== key))
const pkgOnly = (before, after) => ({ files: [{ name: 'package.json', status: 'modified', patch: '' }], packageJson: { before, after } })

const inert = (over = {}) =>
  pr({
    number: 33,
    mergeSha: 'c0',
    authorId: BOT_ID,
    headRef: 'feature/w-3140-box',
    files: [
      { name: 'CLAUDE.md', status: 'modified', patch: '' },
      { name: 'package.json', status: 'modified', patch: '' },
      { name: 'scripts/makeImage.js', status: 'removed' },
      { name: 'scripts/makeImage.test.js', status: 'removed' },
    ],
    commits: [{ authorId: BOT_ID, verified: true }],
    packageJson: { before: sitePkg(scripts), after: sitePkg(without(scripts, 'make-image')) },
    ...over,
  })
const withRenovate = (inertPr) => facts({ commits: [{ sha: 'c0', pr: inertPr }, { sha: 'c1', pr: pr() }] })

test("a PR that can't change the build doesn't stop the Renovate PRs beside it", () => {
  assert.deepEqual(decideDependencyRun(withRenovate(inert())), { ok: true, nothing: false, reasons: [], prs: [33, 7] })
})

test('a gap of build-inert PRs alone publishes nothing', () => {
  assert.deepEqual(decideDependencyRun(facts({ commits: [{ sha: 'c0', pr: inert() }] })), { ok: true, nothing: true, reasons: [], prs: [33] })
})

test('a non-Renovate PR touching anything that could change the build is refused, naming the file', () => {
  const refuse = (over, re) => {
    const r = decideDependencyRun(withRenovate(inert(over)))
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), re)
  }
  const one = (name, status = 'modified', extra = {}) => ({ files: [{ name, status, patch: '', ...extra }] })
  refuse(one('scripts/build.js'), /#33 is not Renovate's and changes scripts\/build\.js, which could change the build/)
  refuse(one('scripts/x.js', 'added'), /#33 is not Renovate's and changes scripts\/x\.js/)
  refuse(one('src/pages/x.md'), /changes src\/pages\/x\.md/)
  refuse(one('apps/web/src/content/x.md'), /changes apps\/web\/src\/content\/x\.md/)
  refuse(one('src/lib/a.test.js'), /changes src\/lib\/a\.test\.js/)
  refuse(one('public/robots.txt'), /changes public\/robots\.txt/)
  refuse(one('astro.config.mjs'), /changes astro\.config\.mjs/)
  refuse(one('pnpm-lock.yaml'), /#33 is not Renovate's and changes pnpm-lock\.yaml/)
  refuse(one('README.md', 'renamed', { previous: 'src/pages/about.md' }), /renames src\/pages\/about\.md to README\.md/)
  const prebuilt = { ...scripts, prebuild: 'node scripts/gen.js' }
  refuse(pkgOnly(sitePkg(prebuilt), sitePkg(without(prebuilt, 'prebuild'))), /removes the package\.json script prebuild/)
  refuse(pkgOnly(sitePkg(scripts), sitePkg(without(scripts, 'build'))), /removes the package\.json script build/)
  refuse(pkgOnly(sitePkg(scripts), sitePkg({ ...scripts, lint: 'eslint .' })), /adds the package\.json script lint/)
  refuse(pkgOnly(sitePkg(scripts), sitePkg(scripts, { dependencies: { astro: '^7.4.0' } })), /changes package\.json beyond removing scripts/)
})

test('a build-inert PR whose checks failed is refused', () => {
  const r = decideDependencyRun(withRenovate(inert({ checks: [{ name: 'ci / ci-site', status: 'completed', conclusion: 'failure' }] })))
  assert.equal(r.ok, false)
  assert.match(r.reasons.join(' '), /#33: check ci \/ ci-site is failure/)
  for (const over of [{ checks: [] }, { statusCount: 1, statusState: 'failure' }, { baseRef: 'develop' }]) {
    assert.equal(decideDependencyRun(withRenovate(inert(over))).ok, false, JSON.stringify(over))
  }
})

test('a Renovate PR is judged only as Renovate, never as build-inert', () => {
  const renovate = pr({ files: [...pr().files, { name: 'CLAUDE.md', status: 'modified', patch: '' }] })
  const r = decideDependencyRun(facts({ commits: [{ sha: 'c1', pr: renovate }] }))
  assert.equal(r.ok, false)
  assert.match(r.reasons.join(' '), /#7 changed more than pnpm-lock\.yaml/)
  assert.doesNotMatch(r.reasons.join(' '), /is not Renovate's/)
})

test('only docs, tests, deleted scripts and script removals are build-inert', () => {
  const files = (...f) => ({ files: f.map(([name, status = 'modified']) => ({ name, status })) })
  assert.deepEqual(inertPrProblems(inert()), [])
  assert.deepEqual(
    inertPrProblems(files(['README.md'], ['docs/setup.md', 'added'], ['tests/e2e/home.spec.js'], ['apps/web/lib/date.test.ts'], ['scripts/old.mjs', 'removed'])),
    [],
  )
  for (const [name, status] of [
    ['tsconfig.json'],
    ['.github/CODEOWNERS'],
    ['.github/workflows/README.md'],
    ['apps/web/package.json'],
    ['apps/web/public/x.md'],
    ['src/tests/a.js'],
    ['package.json', 'added'],
    ['scripts/x.js', 'renamed'],
  ]) {
    assert.match(inertPrProblems(files([name, status])).join(' '), new RegExp(name.replaceAll('.', '\\.')), name)
  }
  assert.match(inertPrProblems({ files: [{ name: 'package.json', status: 'modified' }] }).join(' '), /changes package\.json/, 'no before and after')
  // A pre/post hook of a script that is still there, or removed with it, runs with that script.
  const hooked = { ...scripts, 'premake-image': 'node scripts/fetch.js' }
  assert.match(inertPrProblems(pkgOnly(sitePkg(hooked), sitePkg(without(hooked, 'premake-image')))).join(' '), /removes the package\.json script premake-image/)
  assert.match(inertPrProblems(pkgOnly(sitePkg(scripts), sitePkg({ ...scripts, dev: 'astro dev --host' }))).join(' '), /changes the package\.json script dev/)
  assert.match(inertPrProblems(pkgOnly('{', sitePkg(scripts))).join(' '), /could not be read/)
  assert.match(inertPrProblems({ files: [] }).join(' '), /could not be listed/)
})
