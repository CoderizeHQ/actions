import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  decideDependencyRun,
  directDependencies,
  inertPrProblems,
  isMinorOrPatch,
  isTransitiveUpgrade,
  lockfileChanges,
  packageManagerProblems,
  PLATFORM_ID,
  platformSyncProblems,
  readPr,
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
  // The workflows that decide how a commit is built and released wait for James; merge-renovate.yml is the one exempt.
  for (const name of ['.github/workflows/deploy-preview.yml', '.github/workflows/release.yml']) {
    assert.match(platformSyncProblems(sync({ files: [{ name, status: 'modified' }] })).join(' '), /only James may release/)
  }
  assert.match(platformSyncProblems(sync({ files: [{ name: 'package.json5', status: 'modified' }] })).join(' '), /only James/)
})

// Platform's sync of merge-renovate.yml, as it wrote it to 12voltsupplyhouse-com-web (faf0776 added it, e989908 changed
// it; W-4570). It only merges Renovate's PRs, which are judged as Renovate's, so it is the one workflow a sync may touch.
const MERGE_RENOVATE = '.github/workflows/merge-renovate.yml'
const mergeRenovateSync = (over = {}) => sync({ files: [{ name: MERGE_RENOVATE, status: 'modified' }], ...over })

test("platform's sync of merge-renovate.yml doesn't stop a dependency release (W-4570)", () => {
  assert.deepEqual(platformSyncProblems(mergeRenovateSync()), [])
  assert.deepEqual(platformSyncProblems(sync({ files: [{ name: MERGE_RENOVATE, status: 'added' }] })), [])
  const r = decideDependencyRun(
    facts({
      commits: [
        { sha: 'faf0776', pr: null, commit: sync({ files: [{ name: MERGE_RENOVATE, status: 'added' }] }) },
        { sha: 'e989908', pr: null, commit: mergeRenovateSync() },
        { sha: 'c1', pr: pr() },
      ],
    }),
  )
  assert.deepEqual(r.reasons, [])
  assert.equal(r.ok, true)
})

test('a sync of any other workflow still leaves the release for James', () => {
  const held = (commit, re) => {
    const r = decideDependencyRun(facts({ commits: [{ sha: 's1', pr: null, commit }, { sha: 'c1', pr: pr() }] }))
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), re)
  }
  held(sync({ files: [{ name: '.github/workflows/deploy-preview.yml', status: 'modified' }] }), /changes \.github\/workflows\/deploy-preview\.yml, which only James may release/)
  held(sync({ files: [{ name: '.github/workflows/release.yml', status: 'modified' }] }), /changes \.github\/workflows\/release\.yml, which only James may release/)
  for (const name of [
    '.github/workflows/rebuild.yml',
    '.github/workflows/refresh.yml',
    '.github/workflows/merge-renovate.yaml',
    '.github/workflows/merge-renovate.yml.bak',
    '.github/workflows/x/merge-renovate.yml',
    'merge-renovate.yml',
  ]) {
    held(sync({ files: [{ name, status: 'modified' }] }), /only James may release/)
  }
  // merge-renovate.yml beside another workflow: the other one holds the release.
  const both = sync({
    files: [
      { name: MERGE_RENOVATE, status: 'modified' },
      { name: '.github/workflows/deploy-preview.yml', status: 'modified' },
    ],
  })
  held(both, /changes \.github\/workflows\/deploy-preview\.yml/)
  assert.doesNotMatch(platformSyncProblems(both).join(' '), /merge-renovate/)
})

test('merge-renovate.yml is exempt only in a real platform sync, never renamed in', () => {
  const held = (commit, re) => {
    const r = decideDependencyRun(facts({ commits: [{ sha: 's1', pr: null, commit }, { sha: 'c1', pr: pr() }] }))
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), re)
  }
  held(mergeRenovateSync({ authorId: 74272118 }), /not written by the platform App/)
  held(mergeRenovateSync({ pusherId: 74272118 }), /platform App pushing it/)
  held(mergeRenovateSync({ pusherId: null }), /platform App pushing it/)
  held(mergeRenovateSync({ committerId: PLATFORM_ID }), /GitHub made and signed/)
  held(mergeRenovateSync({ verified: false }), /GitHub made and signed/)
  held(mergeRenovateSync({ parents: 2 }), /merge commit/)
  held(mergeRenovateSync({ filesComplete: false }), /could not all be listed/)
  held(sync({ files: [{ name: MERGE_RENOVATE, status: 'renamed', previous: '.github/workflows/release.yml' }] }), /renames \.github\/workflows\/release\.yml to \.github\/workflows\/merge-renovate\.yml/)
  held(sync({ files: [{ name: MERGE_RENOVATE, status: 'modified', previous: 'src/pages/index.astro' }] }), /renames src\/pages\/index\.astro/)
  // A person's direct commit of it, through GitHub's web editor (web-flow signs that too), is no platform sync.
  held(mergeRenovateSync({ authorId: 74272118, pusherId: 74272118 }), /not written by the platform App/)
  // Nor does a person's PR changing it pass: it is neither Renovate's nor build-inert.
  const human = pr({ number: 9, mergeSha: 's1', authorId: 74272118, headRef: 'fix/merge', files: [{ name: MERGE_RENOVATE, status: 'modified' }] })
  const r = decideDependencyRun(facts({ commits: [{ sha: 's1', pr: human }, { sha: 'c1', pr: pr() }] }))
  assert.equal(r.ok, false)
  assert.match(r.reasons.join(' '), /#9/)
  assert.match(r.reasons.join(' '), /merge-renovate\.yml/)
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

// The fleet's 2026-12-14 make-image cleanup (4mcleaners-com-web #25 and eight more): it deleted the script and its test,
// removed make-image, and took `scripts/*.test.js` out of `test`. Held on 2026-12-15 as "changes the package.json script
// test"; B265 lets a script lose test globs whose every file the PR deletes.
const cleanupScripts = { ...scripts, test: 'node --test scripts/*.test.js src/lib/*.test.js' }
const cleanup = (afterScripts, extraFiles = []) => ({
  files: [
    { name: 'CLAUDE.md', status: 'modified' },
    { name: 'README.md', status: 'modified' },
    { name: 'package.json', status: 'modified' },
    { name: 'scripts/makeImage.js', status: 'removed' },
    { name: 'scripts/makeImage.test.js', status: 'removed' },
    ...extraFiles,
  ],
  packageJson: { before: sitePkg(cleanupScripts), after: sitePkg(afterScripts) },
})
const cleanedTest = { ...without(cleanupScripts, 'make-image'), test: 'node --test src/lib/*.test.js' }

test('a script may drop test globs whose every file the PR deletes (B265, the make-image cleanup)', () => {
  assert.deepEqual(inertPrProblems(cleanup(cleanedTest)), [])
  assert.deepEqual(decideDependencyRun(withRenovate(inert(cleanup(cleanedTest)))), { ok: true, nothing: false, reasons: [], prs: [33, 7] })
})

test('dropping a glob is refused when it still matches a kept file, deletes nothing, or is not a test glob', () => {
  const refused = (afterScripts, extraFiles, why) =>
    assert.match(inertPrProblems(cleanup(afterScripts, extraFiles)).join(' '), /changes the package\.json script test/, why)
  refused(cleanedTest, [{ name: 'scripts/other.test.js', status: 'modified' }], 'a test the glob still matches is changed')
  refused(cleanedTest, [{ name: 'scripts/new.test.js', status: 'added' }], 'a test the glob still matches is added')
  refused({ ...cleanedTest, test: 'node --test' }, [], 'src/lib/*.test.js matched no deleted file')
  refused({ ...cleanedTest, test: 'node --test --watch src/lib/*.test.js' }, [], 'a word added')
  refused({ ...cleanedTest, test: 'node src/lib/*.test.js' }, [], 'a non-glob word dropped')
  refused({ ...cleanedTest, test: 'node --test src/lib/*.test.js scripts/*.test.js' }, [], 'reordered')
  // A script that the build runs may never change this way.
  const built = { ...cleanupScripts, build: 'pnpm test && astro build' }
  assert.match(
    inertPrProblems({ ...cleanup(cleanedTest), packageJson: { before: sitePkg(built), after: sitePkg({ ...cleanedTest, build: built.build }) } }).join(' '),
    /changes the package\.json script test/,
  )
  // Hooks and pre/post scripts are never loosened.
  for (const key of ['build', 'prebuild', 'postinstall', 'pretest']) {
    const b = { ...cleanupScripts, [key]: 'node --test scripts/*.test.js src/lib/*.test.js' }
    const a = { ...cleanedTest, [key]: 'node --test src/lib/*.test.js' }
    assert.match(
      inertPrProblems({ ...cleanup(cleanedTest), packageJson: { before: sitePkg(b), after: sitePkg(a) } }).join(' '),
      new RegExp(`changes the package\\.json script ${key}`),
      key,
    )
  }
})

// Renovate's "update astro monorepo" (coderize-com-web #32, 2026-12-15): astro's minor moved astro's own packages too.
const astroPatch = [
  '-  astro@7.4.14:',
  '+  astro@7.5.0:',
  "-  '@astrojs/internal-helpers@0.13.3':",
  "+  '@astrojs/internal-helpers@0.14.0':",
  "-  '@oxc-project/types@0.160.0':",
  "+  '@oxc-project/types@0.161.0':",
  "+  '@emnapi/core@2.0.0-beta.3':",
  '+    resolution: {integrity: sha512-x}',
].join('\n')
const siteDirect = new Set(['astro', '@astrojs/check', '@astrojs/sitemap', 'tailwindcss'])
const astroPr = (over = {}) => pr({ files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: astroPatch }], ...over })

test('a transitive 0.x minor or prerelease inside a minor direct update passes (B247)', () => {
  const { problems, bumps } = lockfileChanges(astroPatch, siteDirect)
  assert.deepEqual(problems, [])
  assert.deepEqual(bumps.map((b) => `${b.name} ${b.to}`), ['astro 7.5.0', '@astrojs/internal-helpers 0.14.0', '@oxc-project/types 0.161.0'])
  const r = decideDependencyRun(facts({ commits: [{ sha: 'c1', pr: astroPr({ direct: siteDirect }) }] }))
  assert.deepEqual(r, { ok: true, nothing: false, reasons: [], prs: [7] })
})

test('direct packages stay strict: no 0.x minor, no prerelease', () => {
  const check = "-  '@astrojs/check@0.9.0':\n+  '@astrojs/check@0.10.0':"
  assert.match(lockfileChanges(check, siteDirect).problems.join(' '), /^@astrojs\/check 0\.9\.0 → 0\.10\.0 is not a minor or patch/)
  const beta = '-  astro@7.4.14:\n+  astro@7.5.0-beta.1:'
  assert.match(lockfileChanges(beta, siteDirect).problems.join(' '), /^astro@7\.5\.0-beta\.1 is not a plain release version/)
  assert.match(lockfileChanges('+  tailwindcss@5.0.0-alpha.1:', siteDirect).problems.join(' '), /not a plain release version/, 'even a new one')
  assert.match(lockfileChanges('-  astro@7.4.14:\n+  astro@8.0.0:', siteDirect).problems.join(' '), /not a minor or patch/)
})

// The direct update that opens B247's leeway for the transitive moves beside it.
const astroMinor = '-  astro@7.4.14:\n+  astro@7.5.0:\n'

test('a transitive major, 0.x → 1.x, downgrade or non-version is still refused, and says it is transitive', () => {
  const refuse = (patch, re) => assert.match(lockfileChanges(astroMinor + patch, siteDirect).problems.join(' '), re, patch)
  refuse('-  picomatch@2.3.1:\n+  picomatch@4.0.0:', /transitive picomatch 2\.3\.1 → 4\.0\.0 is not a minor or patch update, nor an upgrade within its major/)
  refuse('-  picomatch@2.3.1:\n+  picomatch@3.0.0-beta.1:', /transitive picomatch/)
  refuse("-  '@oxc-project/types@0.161.0':\n+  '@oxc-project/types@1.0.0':", /transitive @oxc-project\/types 0\.161\.0 → 1\.0\.0/)
  refuse("-  '@astrojs/internal-helpers@0.14.0':\n+  '@astrojs/internal-helpers@0.13.3':", /transitive @astrojs\/internal-helpers 0\.14\.0 → 0\.13\.3/)
  refuse("-  '@emnapi/core@2.0.0-beta.3':\n+  '@emnapi/core@2.0.0-beta.2':", /transitive @emnapi\/core/)
  refuse("-  '@emnapi/core@2.0.0':\n+  '@emnapi/core@2.0.0-beta.3':", /transitive @emnapi\/core/)
  refuse('+  odd@1.0.0+build.5:', /transitive odd@1\.0\.0\+build\.5 is not a release or prerelease version/)
  refuse('+  evil@1.0.0-beta.1:\n+    resolution: {tarball: https://evil.example/e.tgz}', /not from the npm registry/)
  // A move today's rules already allow stays allowed for a transitive package.
  assert.deepEqual(lockfileChanges(astroMinor + '-  picomatch@2.3.1:\n+  picomatch@2.3.0:', siteDirect).problems, [])
})

test('without a direct update in the PR, or with one too far, every package is strict (lock-file maintenance)', () => {
  // Renovate's weekly lock-file maintenance: transitive moves only, a 0.x minor among them.
  const maintenance = [
    "-  '@astrojs/internal-helpers@0.13.3':",
    "+  '@astrojs/internal-helpers@0.14.0':",
    '-  picomatch@4.0.2:',
    '+  picomatch@4.0.3:',
  ].join('\n')
  const strictReason = ['@astrojs/internal-helpers 0.13.3 → 0.14.0 is not a minor or patch update']
  assert.deepEqual(lockfileChanges(maintenance, siteDirect).problems, strictReason)
  const r = decideDependencyRun(
    facts({
      commits: [
        {
          sha: 'c1',
          pr: pr({ headRef: 'renovate/lock-file-maintenance', files: [{ name: 'pnpm-lock.yaml', status: 'modified', patch: maintenance }], direct: siteDirect }),
        },
      ],
    }),
  )
  assert.equal(r.ok, false)
  assert.deepEqual(r.reasons, [`#7: ${strictReason[0]}`])
  // A direct package whose only change is its peer suffix hasn't moved, so it opens no leeway.
  const peerOnly = '-  astro@7.5.0(@types/node@26.6.10):\n+  astro@7.5.0(@types/node@26.6.11):\n' + maintenance
  assert.deepEqual(lockfileChanges(peerOnly, siteDirect).problems, strictReason)
  // A direct major refuses the PR, and its transitive moves are judged strictly too.
  assert.deepEqual(lockfileChanges('-  astro@7.4.14:\n+  astro@8.0.0:\n' + maintenance, siteDirect).problems, [
    'astro 7.4.14 → 8.0.0 is not a minor or patch update',
    ...strictReason,
  ])
  // The astro shape still opens it.
  assert.deepEqual(lockfileChanges(astroMinor + maintenance, siteDirect).problems, [])
})

test('transitive upgrades follow semver precedence within the major', () => {
  for (const [from, to] of [
    ['0.13.3', '0.14.0'],
    ['1.2.3', '1.3.0-beta.1'],
    ['2.0.0-beta.2', '2.0.0-beta.10'],
    ['2.0.0-beta.3', '2.0.0'],
    ['2.0.0-1', '2.0.0-alpha'],
  ]) {
    assert.equal(isTransitiveUpgrade(from, to), true, `${from} → ${to}`)
  }
  for (const [from, to] of [
    ['1.2.3', '2.0.0'],
    ['0.9.0', '1.0.0'],
    ['0.14.0', '0.13.3'],
    ['2.0.0', '2.0.0-rc.1'],
    ['2.0.0-beta', '2.0.0-alpha'],
    ['1.2.3', '1.2.3'],
    ['1.2.3', 'latest'],
  ]) {
    assert.equal(isTransitiveUpgrade(from, to), false, `${from} → ${to}`)
  }
})

test('without the direct set every package is strict, as before', () => {
  assert.deepEqual(lockfileChanges(astroPatch).problems, [
    '@astrojs/internal-helpers 0.13.3 → 0.14.0 is not a minor or patch update',
    '@oxc-project/types 0.160.0 → 0.161.0 is not a minor or patch update',
    '@emnapi/core@2.0.0-beta.3 is not a plain release version',
  ])
  assert.equal(lockfileChanges(astroPatch, null).problems.length, 3)
  assert.equal(decideDependencyRun(facts({ commits: [{ sha: 'c1', pr: astroPr() }] })).ok, false)
})

// pnpm 12's lockfile: an env document with pnpm itself, then the site's own, here a workspace of two importers.
const lockfile = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.29.0
        version: 12.29.0

packages:

  pnpm@12.29.0:
    resolution: {integrity: sha512-x}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      prettier:
        specifier: ^3.10.1
        version: 3.10.2

  apps/web:
    dependencies:
      '@astrojs/sitemap':
        specifier: ^3.7.5
        version: 3.7.7
      astro:
        specifier: ^7.4.12
        version: 7.5.0(@types/node@26.6.11)
    optionalDependencies:
      sharp:
        specifier: ^0.34.0
        version: 0.34.5
    dependenciesMeta:
      esbuild:
        injected: true

packages:

  '@astrojs/internal-helpers@0.14.0':
    resolution: {integrity: sha512-y}
    dependencies:
      picomatch: 4.0.3
`
const lockfileDirect = ['@astrojs/sitemap', 'astro', 'pnpm', 'prettier', 'sharp']

test("the direct dependencies are every importer's dependency sections, in every document", () => {
  assert.deepEqual([...directDependencies(lockfile)].sort(), lockfileDirect)
  assert.deepEqual([...directDependencies(lockfile.replaceAll('\n', '\r\n'))].sort(), lockfileDirect)
})

test('a lockfile without readable importers gives no direct set, so everything is strict', () => {
  for (const text of [
    null,
    undefined,
    '',
    'lockfileVersion: 9.0\n\npackages:\n\n  astro@7.5.0:\n',
    "importers:\n\n  .:\n    dependencies:\n      { astro: '7' }\n",
    'importers:\n\n  .:\n    configDependencies: {}\n',
  ]) {
    assert.equal(directDependencies(text), null, JSON.stringify(text))
  }
  assert.equal(directDependencies(lockfile.replace('      astro:', '     astro:')), null, 'an unexpected indent')
})

// GitHub's API for one merged Renovate PR; `lock` answers the request for the lockfile at its merge.
const fakeGitHub = (lock) => async (url) => {
  const path = new URL(url).pathname
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
  if (path.endsWith('/commits/c1/pulls')) {
    return json([
      {
        number: 7,
        merge_commit_sha: 'c1',
        merged_at: '2026-12-15T10:00:00Z',
        base: { ref: 'main' },
        head: { ref: 'renovate/astro-monorepo', sha: 'h1' },
        user: { id: RENOVATE_ID },
      },
    ])
  }
  if (path.endsWith('/pulls/7/files')) return json([{ filename: 'pnpm-lock.yaml', status: 'modified', patch: astroPatch }])
  if (path.endsWith('/pulls/7/commits')) return json([{ author: { id: RENOVATE_ID }, commit: { verification: { verified: true } } }])
  if (path.endsWith('/commits/h1/check-runs')) return json({ check_runs: [{ name: 'ci / ci-site', status: 'completed', conclusion: 'success' }] })
  if (path.endsWith('/commits/h1/status')) return json({ state: 'pending', total_count: 0 })
  if (path.endsWith('/contents/pnpm-lock.yaml')) return lock()
  return json({ message: 'Not Found' }, 404)
}
const base64 = (text) => new Response(JSON.stringify({ content: Buffer.from(text).toString('base64'), encoding: 'base64' }))
const decide = (p) => decideDependencyRun(facts({ commits: [{ sha: 'c1', pr: p }] }))

test("readPr reads the direct set from the lockfile at the merge, so astro's transitive moves pass", async (t) => {
  t.mock.method(globalThis, 'fetch', fakeGitHub(() => base64(lockfile)))
  const p = await readPr('t', 'CoderizeHQ/coderize-com-web', 'c1')
  assert.deepEqual([...p.direct].sort(), lockfileDirect)
  assert.deepEqual(decide(p), { ok: true, nothing: false, reasons: [], prs: [7] })
})

test('readPr treats every package as direct when the lockfile cannot be read', async (t) => {
  for (const lock of [
    () => new Response('{"message":"Server Error"}', { status: 502 }),
    () => new Response('{"message":"Not Found"}', { status: 404 }),
    // Over 1 MB, the contents API answers without the content.
    () => new Response(JSON.stringify({ content: '', encoding: 'none' })),
    () => base64('not: a lockfile\n'),
  ]) {
    t.mock.method(globalThis, 'fetch', fakeGitHub(lock))
    const p = await readPr('t', 'CoderizeHQ/coderize-com-web', 'c1')
    assert.equal(p.direct, null)
    const r = decide(p)
    assert.equal(r.ok, false)
    assert.match(r.reasons.join(' '), /#7: @astrojs\/internal-helpers 0\.13\.3 → 0\.14\.0 is not a minor or patch update/)
  }
})
