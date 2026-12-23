import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { checkRun, DELETE_FLOOR, deleteGuard, isStoredKeyFor, liveRoleArn, makeManifest, manifestKey, planSync, previewRoleArn, readManifest, rebuildPrefix, refreshRef, storedKey, storedPrefix } from './build.mjs'
import { CACHE_IMMUTABLE, CACHE_SHORT, cacheControlFor, checkPath, contentTypeFor, isAstroImageVariant, isContentHashed, walkBuild } from './files.mjs'
import { checkClaims, decodeClaims } from './oidc.mjs'
import { notClosedToEveryCrawler, robotsGroups } from './robots.mjs'

test('robots.txt groups: consecutive user agents share one, rules before any agent are ignored', () => {
  assert.deepEqual(robotsGroups('Disallow: /x\nUser-agent: A\nUser-agent: B\nDisallow: /\nUser-agent: *\nAllow: /\n'), [
    { agents: ['a', 'b'], rules: [{ field: 'disallow', value: '/' }] },
    { agents: ['*'], rules: [{ field: 'allow', value: '/' }] },
  ])
})

test('closed to every crawler: a * group, and every group disallows / with no Allow path', () => {
  assert.deepEqual(notClosedToEveryCrawler('# app\nUser-agent: *\nDisallow: /\n'), [])
  assert.deepEqual(notClosedToEveryCrawler('User-agent: GPTBot\nUser-agent: *\nDisallow: /\nAllow:\n'), [])
  assert.deepEqual(notClosedToEveryCrawler('User-agent: Googlebot\nDisallow: /\n'), ['robots.txt has no `User-agent: *` group'])
  assert.deepEqual(notClosedToEveryCrawler('User-agent: *\nDisallow: /\nUser-agent: Bingbot\nDisallow: /private\n'), ["robots.txt's group for bingbot doesn't disallow /"])
  assert.deepEqual(notClosedToEveryCrawler('User-agent: *\nDisallow: /\nAllow: /e/\n'), ["robots.txt's group for * allows /e/"])
  // Any line between User-agent lines ends the group: the * group here has only a Crawl-delay.
  assert.deepEqual(notClosedToEveryCrawler('User-agent: *\nCrawl-delay: 10\nUser-agent: Googlebot\nDisallow: /\n'), ["robots.txt's group for * doesn't disallow /"])
})

const SHA = 'a'.repeat(40)

test('hashed bundles are cached for a year, everything else for 5 minutes', () => {
  assert.equal(cacheControlFor('_astro/index.DQ3k2zL8.js'), CACHE_IMMUTABLE)
  assert.equal(cacheControlFor('_astro/hero.Ab12Cd34_Z1abcd.webp'), CACHE_IMMUTABLE)
  assert.equal(cacheControlFor('assets/index-BcDeFgH1.css'), CACHE_IMMUTABLE)
  assert.equal(cacheControlFor('index.html'), CACHE_SHORT)
  assert.equal(cacheControlFor('_astro/page.html'), CACHE_SHORT)
  assert.equal(cacheControlFor('robots.txt'), CACHE_SHORT)
  assert.equal(cacheControlFor('logo.png'), CACHE_SHORT)
  assert.equal(cacheControlFor('images/photo.DQ3k2zL8.jpg'), CACHE_SHORT)
})

test('only a bundler-hashed name is cached immutable: a fixed name a person wrote changes under that name', () => {
  // All immutable under the old looser rule (any 8+ of [A-Za-z0-9_-] after a - or .), so a changed file under the same
  // name stayed stale for a year for returning visitors. Now 5 minutes.
  for (const f of [
    'assets/hero-1920x1080.jpg',
    'assets/Newsletter-December.png',
    'assets/photo-summer2024.jpg',
    'assets/logo-dark-mode.svg',
    'assets/icon-maskable-512.png',
    '_astro/team-photo-2024_Z1abc.webp', // Astro's optimised remote image: named from the URL, not the content
  ]) {
    assert.equal(cacheControlFor(f), CACHE_SHORT, f)
  }
  for (const f of ['logo-dark.svg', 'assets/logo-dark.svg']) assert.equal(cacheControlFor(f), CACHE_SHORT, f)
  // Real bundler names stay immutable: Vite/Rolldown, Astro, and Astro's optimised images (a hash, _, a shorthash).
  for (const f of [
    'assets/index-DdKRjIu7.js',
    'assets/tow-B3FIx-3L.png',
    '_astro/AboutPage.Dx-oGKXF.js',
    '_astro/icon.6reJa1b9_nw6iD.webp',
    '_astro/hero.Ab12Cd34_Z1abcd.avif',
    'assets/index-DdKRjIu7.js.map', // short under the old rule (8 characters before .map); a hashed file's own map
  ]) {
    assert.equal(cacheControlFor(f), CACHE_IMMUTABLE, f)
  }
})

test('one rule: whatever is cached immutable is what the delete guard leaves out, and nothing else', () => {
  for (const f of [...sandyLive, ...coderizeDevHashed, ...coderizeDevUnhashed]) {
    assert.equal(cacheControlFor(f) === CACHE_IMMUTABLE, isContentHashed(f), f)
  }
})

test('content types follow the extension', () => {
  assert.equal(contentTypeFor('a/b/index.html'), 'text/html; charset=utf-8')
  assert.equal(contentTypeFor('sitemap-index.xml'), 'application/xml; charset=utf-8')
  assert.equal(contentTypeFor('x.WOFF2'), 'font/woff2')
  assert.equal(contentTypeFor('LICENSE'), 'application/octet-stream')
})

test('role ARNs come from the site name, and a bad site name is refused', () => {
  assert.equal(previewRoleArn('sbmcdn-com'), 'arn:aws:iam::798070830797:role/coderizehq-preview-deploy-sbmcdn-com')
  assert.equal(liveRoleArn('sbmcdn-com'), 'arn:aws:iam::243891826043:role/coderizehq-live-publish-sbmcdn-com')
  assert.throws(() => previewRoleArn('sbmcdn.com'))
  assert.throws(() => previewRoleArn('../x'))
  assert.throws(() => previewRoleArn('a'.repeat(39)), 'longer than IAM role names allow')
  assert.ok(previewRoleArn('a'.repeat(38)).length <= 64 + 'arn:aws:iam::798070830797:role/'.length)
  assert.throws(() => storedKey('sbmcdn-com', 'HEAD', 'index.html'))
})

test('unsafe build paths are refused', () => {
  for (const p of ['/etc/passwd', 'a/../b', 'a//b', './a', 'a\\b', 'a\nb']) assert.throws(() => checkPath(p), p)
  checkPath('a/b c/d.html')
})

test('walkBuild lists files sorted with hashes, and refuses symlinks', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'walk-'))
  await mkdir(path.join(dir, 'about'))
  await writeFile(path.join(dir, 'index.html'), 'home')
  await writeFile(path.join(dir, 'about', 'index.html'), 'about')
  const files = await walkBuild(dir)
  assert.deepEqual(files.map((f) => f.path), ['about/index.html', 'index.html'])
  assert.equal(files[1].sha256, '4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942')
  assert.equal(files[1].size, 4)

  try {
    await symlink(path.join(dir, 'index.html'), path.join(dir, 'link.html'))
  } catch {
    t.diagnostic('symlinks unavailable here; skipped that part')
    return
  }
  await assert.rejects(walkBuild(dir), /symlink/)
})

test('an empty build is refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'empty-'))
  await assert.rejects(walkBuild(dir), /no files/)
})

test('a manifest round-trips, and one for another site, repo or commit is refused', () => {
  const m = makeManifest({
    site: 'sbmcdn-com',
    repo: 'CoderizeHQ/gate-test-web',
    commit: SHA,
    workflowSha: 'b'.repeat(40),
    lockfileSha256: 'c'.repeat(64),
    created: '2026-11-14T00:00:00.000Z',
    files: [{ path: 'index.html', size: 4, sha256: 'd'.repeat(64), md5: 'x' }],
  })
  assert.deepEqual(m.files, { 'index.html': { size: 4, sha256: 'd'.repeat(64) } })
  const who = { site: 'sbmcdn-com', repo: 'CoderizeHQ/gate-test-web', commit: SHA }
  assert.equal(m.version, 1, "a commit's own build is still version 1, so an older release reads it")
  assert.deepEqual(readManifest(m, who), [{ path: 'index.html', size: 4, sha256: 'd'.repeat(64), key: storedKey('sbmcdn-com', SHA, 'index.html') }])
  assert.throws(() => readManifest(m, { ...who, site: 'other-com' }), /site/)
  assert.throws(() => readManifest(m, { ...who, repo: 'CoderizeHQ/x' }), /repo/)
  assert.throws(() => readManifest(m, { ...who, commit: 'e'.repeat(40) }), /commit/)
  assert.throws(() => readManifest({ ...m, files: {} }, who), /no files/)
})

test('planSync copies new and changed files and deletes the rest', () => {
  const plan = planSync(
    [
      { path: 'index.html', etag: 'new' },
      { path: 'about/index.html', etag: 'same' },
      { path: 'contact/index.html', etag: 'c' },
    ],
    [
      { key: 'index.html', etag: 'old' },
      { key: 'about/index.html', etag: 'same' },
      { key: 'gone.html', etag: 'g' },
    ],
  )
  assert.deepEqual(plan, { copies: ['index.html', 'contact/index.html'], deletes: ['gone.html'], unchanged: 1 })
})

// n unhashed files: pages, as the guard counts them.
const pages = (n, from = 0) => Array.from({ length: n }, (_, i) => `page-${from + i}/index.html`)

test('the mass-delete guard allows small deletions and refuses large shares', () => {
  const guard = (current, deletes, maxShare) => deleteGuard({ current: pages(current), deletes: pages(deletes), maxShare }).refusal
  assert.equal(guard(12, DELETE_FLOOR), null)
  assert.equal(guard(400, 100), null)
  assert.match(guard(400, 101), /would delete 101 of 400 unhashed files \(more than 25%\)/)
  assert.match(guard(40, 39), /refusing/)
  assert.equal(guard(40, 39, 1), null)
  assert.match(guard(40, 1, 2), /between 0 and 1/)
  assert.equal(guard(40, 0), null)
})

// Sandy Streets (sandystreets-coderize-dev) after vite 8.3.8 -> 8.4.0: Rolldown merged pixi's shared chunks, so 14
// hashed chunks in assets/ went and merged ones came; every unhashed file stayed. The old guard refused 14 of 38. The
// names are Sandy's build's own.
const sandyUnhashed = ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'index.html', 'manifest.webmanifest', 'privacy.html', 'robots.txt', 'sw.js']
const sandyKept = ['assets/index-DyVD3qka.css', 'assets/bus-CQL_EcNc.png', 'assets/car-fOU42Pnn.png', 'assets/mini-BPnHc0Tl.png', 'assets/school-CvphxyXa.png', 'assets/tow-B3FIx-3L.png', 'assets/van-BkUo0nc-.png']
const sandyFonts = ['hebrew-500-normal-BtShCMVp.woff', 'hebrew-500-normal-DdMTjgiE.woff2', 'hebrew-600-normal-BiVDObXj.woff', 'hebrew-600-normal-CTBxhdlE.woff2', 'latin-500-normal-B0JifZgm.woff2', 'latin-500-normal-BL692wg7.woff', 'latin-600-normal-C4zohCW5.woff2', 'latin-600-normal-CcrEjrB4.woff'].map((f) => `assets/fredoka-${f}`)
const sandyGone = ['Cache-DG0UxZlh', 'CanvasPool-CxWesItv', 'Filter-VhWdsLns', 'GCManagedHash-BHkG8zC1', 'GraphicsContext-D5t9GquS', 'RenderTargetSystem-9gH1iJA1', 'browserAll-0hm0q9c3', 'canvasUtils-96ky4uWT', 'getTexelRangeRects-B4FJHZZo', 'getTextureBatchBindGroup-Bz8u6FML', 'index-DdKRjIu7', 'init-C1ZeneNN', 'web-RvJ1Ddb_', 'webworkerAll-DcOkd7xG'].map((c) => `assets/${c}.js`)
const sandyLive = [...sandyUnhashed, ...sandyKept, ...sandyFonts, ...sandyGone]

test("the mass-delete guard: Sandy Streets' re-chunk passes, 14 chunks of 38 files replaced", () => {
  assert.equal(sandyLive.length, 38)
  const r = deleteGuard({ current: sandyLive, deletes: sandyGone })
  assert.equal(r.refusal, null)
  // browserAll-0hm0q9c3.js has no capital, so it counts as an ordinary file: 1 of 10, under 25%.
  assert.equal(r.summary, 'delete guard: 13 content-hashed files replaced (not counted), 1 of 10 unhashed files deleted')
})

test('the mass-delete guard: above 10 deletions in all, the unhashed share counts however few the unhashed files', () => {
  // A broken Sandy build that keeps only index.html: 9 of 10 unhashed go with 28 chunks. 9 alone is under the floor.
  const broken = sandyLive.filter((f) => f !== 'index.html')
  assert.match(deleteGuard({ current: sandyLive, deletes: broken }).refusal, /would delete 9 of 10 unhashed files \(more than 25%\), besides 28 content-hashed files replaced; refusing/)
  // A site dropping 1 page of 9 while 14 chunks are re-chunked: 15 deletions, 1 of 9 counted, allowed.
  const chunks = Array.from({ length: 20 }, (_, i) => `assets/chunk${i}-B${String(i).padStart(2, '0')}x9kq_.js`)
  assert.equal(deleteGuard({ current: [...pages(9), ...chunks], deletes: [...pages(1), ...chunks.slice(0, 14)] }).refusal, null)
  // 10 deletions or fewer in all still always pass, as before: a 3-file site can still lose all three.
  const tiny = ['index.html', 'about.html', 'robots.txt']
  assert.equal(deleteGuard({ current: tiny, deletes: tiny }).refusal, null)
})

test('the mass-delete guard still refuses a wrong build folder, however few the pages', () => {
  // build-dir pointed at dist/assets: the build is Sandy's chunks at the root, and every key there now is deleted.
  const r = deleteGuard({ current: sandyLive, deletes: sandyLive })
  assert.match(r.refusal, /would delete 10 of 10 unhashed files \(more than 25%\), leaving none of the site's pages, besides 28 content-hashed files replaced; refusing/)
  assert.equal(deleteGuard({ current: sandyLive, deletes: sandyLive, maxShare: 1 }).refusal, null)
  // An Astro site with 3 pages and 9 hashed files, built from the wrong folder: 12 deletions, every page among them.
  const astro = ['index.html', 'about/index.html', 'robots.txt', ...Array.from({ length: 9 }, (_, i) => `_astro/Part${i}.B3x9kq_Z.js`)]
  assert.match(deleteGuard({ current: astro, deletes: astro }).refusal, /would delete 3 of 3 unhashed files .*leaving none/)
  // Nothing unhashed there at all: more than 10 hashed deletions can't be checked against anything, so refused.
  const hashedOnly = sandyGone.filter(isContentHashed)
  assert.match(deleteGuard({ current: hashedOnly, deletes: hashedOnly }).refusal, /the site has no unhashed files \(no pages\) to check the deletions against, besides 13/)
  assert.equal(deleteGuard({ current: hashedOnly, deletes: hashedOnly.slice(0, 2) }).refusal, null)
})

test('the mass-delete guard refuses dropping 30% of the pages, whatever hashed churn comes with it', () => {
  const assets = Array.from({ length: 100 }, (_, i) => `_astro/Chunk${i}.B3x9kq_Z.js`)
  const r = deleteGuard({ current: [...pages(50), ...assets], deletes: [...pages(15), ...assets.slice(0, 60)] })
  assert.match(r.refusal, /would delete 15 of 50 unhashed files \(more than 25%\), besides 60 content-hashed files replaced; refusing/)
  // 12 of 50 is 24%: allowed, and the hashed 60 don't push it over.
  assert.equal(deleteGuard({ current: [...pages(50), ...assets], deletes: [...pages(12), ...assets.slice(0, 60)] }).refusal, null)
})

// Real names from Sandy Streets' (Vite 8) and coderize-dev's (Astro 5) builds.
const coderizeDevHashed = [
  'assets/index-DdKRjIu7.js', // Vite/Rolldown, <name>-<hash>
  'assets/index-DyVD3qka.css',
  'assets/tow-B3FIx-3L.png', // a dash inside the hash
  'assets/van-BkUo0nc-.png', // ... or ending it
  'assets/web-RvJ1Ddb_.js',
  'assets/fredoka-latin-500-normal-B0JifZgm.woff2', // a dashed name
  'assets/canvasUtils-96ky4uWT.js',
  'assets/index-DdKRjIu7.js.map',
  '_astro/About.CxMefnTp.js', // Astro, <name>.<hash>
  '_astro/AboutPage.Dx-oGKXF.js',
  '_astro/analytics.nPoK8yR_.js',
  '_astro/BrowserMockup.4UHWQOh-.js',
  '_astro/arrow-up-right.ChoZv8DD.js',
  // Astro's optimised images: the source's <name>.<hash>, then _ and the transform's shorthash (a leading Z when
  // negative). The source's hash covers its content, the shorthash the size and format.
  '_astro/icon.6reJa1b9_nw6iD.webp',
  '_astro/hero.Ab12Cd34_Z1abcd.avif',
  '_astro/team.B3x9kq_Z_2dQ7xa.jpg',
]
const coderizeDevUnhashed = [
  'index.html',
  'about-us.html',
  'logo-dark.svg',
  'robots.txt',
  'sw.js',
  'icon-maskable-512.png',
  'blog/ada-title-ii-deadline-extended/index.html',
  'images/photo.DQ3k2zL8.jpg', // outside _astro/ and assets/
  '_astro/page.html', // a page always counts
  'assets/logo-dark.svg',
  'assets/logo-dark-mode.svg',
  'assets/photo-summer2024.jpg', // mmer2024 isn't after a - or .
  'assets/logo-version2.svg', // version2: no capital
  'assets/badge-v2final.png', // v2final: 7 characters
  'assets/badge-final-v2.svg',
  'assets/hero-1920x1080.jpg',
  'assets/photo-20241201.jpg',
  'assets/Newsletter-December.png', // a capitalised word
  'assets/brochure-Ab12Cd34.pdf', // not an asset type a bundler hashes
  'assets/index-DdKRjIu7', // no extension
  // Astro's optimised remote and data: images: named from the URL (or its shorthash), not the content.
  '_astro/team-photo-2024_Z1abc.webp',
  '_astro/Z2kQ9x_1bC3d.webp',
  // Not Astro's image form: a script, a source map, no name, a word for a hash.
  '_astro/icon.6reJa1b9_nw6iD.js',
  '_astro/icon.6reJa1b9_nw6iD.webp.map',
  '_astro/.6reJa1b9_nw6iD.webp',
  '_astro/hero.December_ab12.webp',
  // Real hashes counted as ordinary files, on the safe side: no capital, a capitalised word.
  'assets/browserAll-0hm0q9c3.js',
  '_astro/external-link.ga2vdgt3.js',
  '_astro/circle-check-big.Dfpkqkaa.js',
]

test('content-hashed: Vite/Rolldown and Astro bundle names, not names a person wrote', () => {
  const sandyHashed = [...sandyKept, ...sandyFonts, ...sandyGone.filter((f) => f !== 'assets/browserAll-0hm0q9c3.js')]
  for (const f of [...coderizeDevHashed, ...sandyHashed]) assert.equal(isContentHashed(f), true, f)
  for (const f of [...coderizeDevUnhashed, ...sandyUnhashed]) assert.equal(isContentHashed(f), false, f)
})

test("the mass-delete guard: an Astro site re-rendering its optimised images isn't refused for them", () => {
  // A quality or width change gives every optimised image a new shorthash: 40 go, 40 new ones come, no page goes.
  const images = Array.from({ length: 40 }, (_, i) => `_astro/photo${i}.B3x9kq_Z_${i}aB.webp`)
  const r = deleteGuard({ current: [...pages(20), ...images], deletes: images })
  assert.equal(r.refusal, null)
  assert.equal(r.summary, 'delete guard: 40 content-hashed files replaced (not counted), 0 of 20 unhashed files deleted')
  // Its pages still count: dropping 6 of 20 with them is refused.
  assert.match(deleteGuard({ current: [...pages(20), ...images], deletes: [...pages(6), ...images] }).refusal, /would delete 6 of 20 unhashed files/)
})

test("Astro's image variants: optimised images of local and remote sources in _astro/, nothing else", () => {
  for (const f of [
    '_astro/043d0a0c-9aa5-4ba3-9c43-723b0ca13786_2cTXzX.webp', // a remote image (icrotary.com's gallery)
    '_astro/x_Z2m2vH8.avif', // a negative shorthash: a leading Z, 7 characters
    '_astro/icon.6reJa1b9_nw6iD.webp', // a local image, content-hashed too
  ]) assert.equal(isAstroImageVariant(f), true, f)
  for (const f of [
    '_astro/Foo.B3x9kq_Z.js', // a script
    'assets/a_b1.png', // Vite's folder, not Astro's
    '_astro/_abc.webp', // nothing before the _
    'about/photo_ab12.webp', // outside _astro/
  ]) assert.equal(isAstroImageVariant(f), false, f)
})

test('a remote image variant keeps the short cache', () => {
  const remote = '_astro/043d0a0c-9aa5-4ba3-9c43-723b0ca13786_2cTXzX.webp'
  assert.equal(isContentHashed(remote), false)
  assert.equal(cacheControlFor(remote), CACHE_SHORT)
})

// icrotary.com after its gallery import: the site renders the newest photos, so all 407 optimised variants of remote
// photos were replaced at one rebuild while every page stayed. The old guard refused "406 of 484 unhashed files".
const remoteVariants = (n, from = 0) => Array.from({ length: n }, (_, i) => `_astro/${String(from + i).padStart(8, '0')}-9aa5-4ba3-9c43-723b0ca13786_2cTX${i % 10}.webp`)

test("the mass-delete guard: replacing a gallery's remote image variants passes, dropping the pages doesn't", () => {
  const r = deleteGuard({ current: [...pages(78), ...remoteVariants(407)], deletes: remoteVariants(407) })
  assert.equal(r.refusal, null)
  assert.equal(r.summary, 'delete guard: 0 content-hashed files replaced (not counted), 407 image variants replaced (not counted), 0 of 78 unhashed files deleted')
  // 406 pages of 484 still go nowhere, whatever variants come with them.
  assert.match(deleteGuard({ current: [...pages(484), ...remoteVariants(407)], deletes: pages(406) }).refusal, /would delete 406 of 484 unhashed files \(more than 25%\); refusing/)
  assert.match(
    deleteGuard({ current: [...pages(484), ...remoteVariants(407)], deletes: [...pages(406), ...remoteVariants(407)] }).refusal,
    /would delete 406 of 484 unhashed files \(more than 25%\), besides 407 image variants replaced; refusing/,
  )
  // A site whose only files are variants has nothing to check a large deletion against: refused, as for hashed files.
  assert.match(deleteGuard({ current: remoteVariants(20), deletes: remoteVariants(20) }).refusal, /no unhashed files \(no pages\).*besides 20 image variants replaced/)
})

test('OIDC claims must name this workflow, its commit, the repo and the commit', () => {
  const claims = {
    job_workflow_ref: 'CoderizeHQ/actions/.github/workflows/deploy-preview.yml@refs/tags/v1',
    job_workflow_sha: 'b'.repeat(40),
    repository: 'CoderizeHQ/gate-test-web',
    sha: SHA,
  }
  const jwt = `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`
  assert.deepEqual(decodeClaims(jwt), claims)
  const want = { workflow: 'deploy-preview.yml', workflowSha: 'b'.repeat(40), repo: 'CoderizeHQ/gate-test-web', commit: SHA }
  assert.deepEqual(checkClaims(claims, want), [])
  assert.equal(checkClaims(claims, { ...want, workflow: 'release.yml' }).length, 1)
  assert.equal(checkClaims({ ...claims, job_workflow_sha: 'f'.repeat(40) }, want).length, 1)
  assert.equal(checkClaims({ ...claims, job_workflow_ref: 'evil/actions/.github/workflows/deploy-preview.yml@v1' }, want).length, 1)
})

test("a content rebuild is stored in its own folder under the commit's, named for its run", () => {
  assert.equal(storedKey('sbmcdn-com', SHA, 'index.html', '4242'), `_builds/sbmcdn-com/${SHA}/rebuilds/4242/files/index.html`)
  assert.equal(manifestKey('sbmcdn-com', SHA, '4242'), `_builds/sbmcdn-com/${SHA}/rebuilds/4242/manifest.json`)
  assert.equal(rebuildPrefix('sbmcdn-com', SHA, 4242), `_builds/sbmcdn-com/${SHA}/rebuilds/4242/`)
  // Without a run, the commit's own build, as always.
  assert.equal(manifestKey('sbmcdn-com', SHA), `_builds/sbmcdn-com/${SHA}/manifest.json`)
  assert.equal(storedPrefix('sbmcdn-com', SHA, null), `_builds/sbmcdn-com/${SHA}/`)
  for (const run of ['0', '-1', '12a', '../x', '1'.repeat(21), '']) assert.throws(() => checkRun(run), run)
  assert.equal(checkRun(19489012345), '19489012345')
})

test("a content rebuild's manifest says which rebuild it is, and only that rebuild's reader takes it", () => {
  const base = { site: 'sbmcdn-com', repo: 'CoderizeHQ/gate-test-web', commit: SHA, workflowSha: 'b'.repeat(40), lockfileSha256: 'c'.repeat(64), created: 'x', files: [{ path: 'index.html', size: 4, sha256: 'd'.repeat(64) }] }
  const m = makeManifest({ ...base, rebuild: { run: '4242', contentSha256: 'e'.repeat(64) } })
  assert.deepEqual(m.rebuild, { run: '4242', content_sha256: 'e'.repeat(64) })
  assert.equal('rebuild' in makeManifest(base), false)
  const who = { site: 'sbmcdn-com', repo: 'CoderizeHQ/gate-test-web', commit: SHA }
  assert.equal(readManifest(m, { ...who, rebuild: '4242' }).length, 1)
  assert.throws(() => readManifest(m, who), /is a content rebuild, not the commit's own build/)
  assert.throws(() => readManifest(m, { ...who, rebuild: '4243' }), /isn't content rebuild 4243's/)
  assert.throws(() => readManifest(makeManifest(base), { ...who, rebuild: '4242' }), /isn't content rebuild 4242's/)
  assert.equal(m.version, 1, 'a content rebuild is still version 1, so an older release reads it')
})

// W-2156 review of 8bbada1: only a data refresh that reuses objects is written as version 2. Everything else keeps the
// version 1 format an older release (a pinned v1.x, or v1 moved back) reads, since a write-once manifest can't be
// rewritten for it later.
test('only a data refresh that reuses an object writes version 2; a key anywhere else is refused', () => {
  const site = 'lapeerrealty-com'
  const repo = 'CoderizeHQ/lapeerrealty-com-mono'
  const sha = (c) => c.repeat(64)
  const fields = { site, repo, commit: SHA, workflowSha: 'b'.repeat(40), lockfileSha256: 'c'.repeat(64), created: 'x' }
  const plain = [{ path: 'index.html', size: 4, sha256: sha('d') }]
  const reused = [{ path: 'index.html', size: 4, sha256: sha('d'), key: storedKey(site, SHA, 'index.html'), md5: '0'.repeat(32) }]
  const v1Shape = (m) => {
    assert.equal(m.version, 1)
    assert.deepEqual(m.files, { 'index.html': { size: 4, sha256: sha('d') } })
  }
  v1Shape(makeManifest({ ...fields, files: plain }))
  v1Shape(makeManifest({ ...fields, files: plain, rebuild: { run: '4242', contentSha256: null } }))
  v1Shape(makeManifest({ ...fields, files: plain, refresh: { run: '200' } }))
  // A key naming the file's own place in this build is no reuse: still version 1, no key written.
  v1Shape(makeManifest({ ...fields, files: [{ ...plain[0], key: storedKey(site, SHA, 'index.html', refreshRef('200')) }], refresh: { run: '200' } }))
  v1Shape(makeManifest({ ...fields, files: [{ ...plain[0], key: storedKey(site, SHA, 'index.html') }] }))
  assert.equal(makeManifest({ ...fields, files: reused, refresh: { run: '200' } }).version, 2)

  // A commit's own build or a content rebuild can't reuse another build's object, in either direction.
  assert.throws(() => makeManifest({ ...fields, files: [{ ...plain[0], key: storedKey(site, SHA, 'index.html', refreshRef('100')) }] }), /only a data refresh reuses/)
  assert.throws(() => makeManifest({ ...fields, files: reused, rebuild: { run: '4242', contentSha256: null } }), /only a data refresh reuses/)
  const keyed = { ...makeManifest({ ...fields, files: reused, refresh: { run: '200' } }) }
  const who = { site, repo, commit: SHA }
  assert.throws(() => readManifest({ ...keyed, refresh: undefined }, who), /only a data refresh's manifest can/)
  assert.throws(
    () => readManifest({ ...keyed, refresh: undefined, rebuild: { run: '4242', content_sha256: null } }, { ...who, rebuild: '4242' }),
    /only a data refresh's manifest can/,
  )
  // A version 2 manifest without keys (never written, but well-formed) still reads.
  assert.equal(readManifest({ ...makeManifest({ ...fields, files: plain, refresh: { run: '200' } }), version: 2 }, { ...who, rebuild: refreshRef('200') }).length, 1)
})

// Manifest version 2 (W-2156): a refresh's entry may name the object another stored build of the same commit holds.
test('manifest v2: a reused entry keeps its key, and readManifest resolves and checks every key', () => {
  const site = 'lapeerrealty-com'
  const repo = 'CoderizeHQ/lapeerrealty-com-mono'
  const who = { site, repo, commit: SHA, rebuild: refreshRef('200') }
  const sha = (c) => c.repeat(64)
  const own = storedKey(site, SHA, 'index.html')
  const base = { site, repo, commit: SHA, workflowSha: 'b'.repeat(40), lockfileSha256: 'c'.repeat(64), created: 'x', refresh: { run: '200' } }
  const m = makeManifest({
    ...base,
    files: [
      { path: 'index.html', size: 4, sha256: sha('d'), md5: 'd'.repeat(32), key: own },
      { path: 'listings/a/index.html', size: 5, sha256: sha('e'), md5: 'e'.repeat(32), key: storedKey(site, SHA, 'listings/a/index.html', refreshRef('100')) },
      { path: 'listings/b/index.html', size: 6, sha256: sha('f'), md5: 'f'.repeat(32), key: storedKey(site, SHA, 'listings/b/index.html', refreshRef('200')) },
      { path: 'new.html', size: 7, sha256: sha('a'), md5: 'a'.repeat(32) },
    ],
  })
  assert.equal(m.version, 2)
  assert.equal(m.files['index.html'].key, own)
  assert.equal('key' in m.files['listings/b/index.html'], false, "its own folder's key isn't written")
  assert.equal('key' in m.files['new.html'], false)
  assert.deepEqual(
    readManifest(m, who).map((f) => f.key),
    [own, storedKey(site, SHA, 'listings/a/index.html', refreshRef('100')), storedKey(site, SHA, 'listings/b/index.html', refreshRef('200')), storedKey(site, SHA, 'new.html', refreshRef('200'))],
  )
  // A content rebuild's object is a stored build of the commit too.
  assert.ok(isStoredKeyFor(storedKey(site, SHA, 'index.html', '4242'), { site, commit: SHA, file: 'index.html' }))

  const withKey = (key) => ({ ...m, files: { ...m.files, 'index.html': { size: 4, sha256: sha('d'), key } } })
  const refused = {
    'another commit': storedKey(site, 'e'.repeat(40), 'index.html'),
    'another site': storedKey('sbmcdn-com', SHA, 'index.html'),
    'a parent folder': `_builds/${site}/${SHA}/files/../${SHA}/files/index.html`,
    '.. in the run': `_builds/${site}/${SHA}/refreshes/../files/index.html`,
    'not a files/ object': manifestKey(site, SHA),
    'another file': storedKey(site, SHA, 'about/index.html'),
    'another folder kind': `_builds/${site}/${SHA}/other/100/files/index.html`,
    'a live key': 'index.html',
    'a number': 7,
    'an empty key': '',
  }
  for (const [what, key] of Object.entries(refused)) {
    assert.throws(() => readManifest(withKey(key), who), /isn't index\.html in a stored build of lapeerrealty-com/, what)
    if (typeof key === 'string' && key) assert.throws(() => makeManifest({ ...base, files: [{ path: 'index.html', size: 4, sha256: sha('d'), key }] }), /can't reuse/, what)
  }
  // Version 1 never had keys: one there is refused, and a v1 manifest without keys reads with its own folder's.
  assert.throws(() => readManifest({ ...withKey(own), version: 1 }, who), /names a key, which a version 1 manifest can't/)
  const v1 = { ...m, version: 1, files: { 'index.html': { size: 4, sha256: sha('d') } } }
  assert.deepEqual(readManifest(v1, who), [{ path: 'index.html', size: 4, sha256: sha('d'), key: storedKey(site, SHA, 'index.html', refreshRef('200')) }])
  assert.throws(() => readManifest({ ...m, version: 3 }, who), /manifest version 3 is not 1 or 2/)
})
