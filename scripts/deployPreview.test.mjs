// A dry run of deploy-preview's storing and publishing against a temp build folder and an in-memory S3.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { publishFeedPreview, publishPreview, storeBuild } from './deployPreview.mjs'
import { manifestKey, PREVIEW_BUCKET, PREVIEW_DISTRIBUTION, refreshRef, storedKey } from './lib/build.mjs'
import { CACHE_IMMUTABLE, hashes } from './lib/files.mjs'
import { memoryStore } from './lib/memoryStore.mjs'

const site = 'sbmcdn-com'
const repo = 'CoderizeHQ/gate-test-web'
const commit = '1'.repeat(40)
const common = { site, repo, commit, workflowSha: '2'.repeat(40), lockfileSha256: '3'.repeat(64), log: () => {} }

async function build(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'build-'))
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await writeFile(path.join(dir, name), body)
  }
  return dir
}

const site1 = {
  'index.html': '<h1>home</h1>',
  'about/index.html': '<h1>about</h1>',
  '_astro/app.DQ3k2zL8.js': 'console.log(1)',
  'manifest.json': '{"name":"web app manifest"}',
}

test('stores the build write-once with its manifest last, then publishes it', async () => {
  const store = memoryStore()
  const buildDir = await build(site1)
  const stored = await storeBuild({ store, buildDir, ...common })
  assert.equal(stored.reused, false)
  assert.equal(stored.files.length, 4)

  const puts = store.calls.filter((c) => c[0] === 'put').map((c) => c[2])
  assert.equal(puts.at(-1), manifestKey(site, commit), 'manifest written last')
  const manifest = JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit))).body)
  // A commit's own build reuses nothing, so its manifest is still version 1 in exactly the old shape: a release on an
  // older actions commit (a pinned v1.x, or v1 moved back) reads it, and a write-once manifest can't be rewritten later.
  assert.equal(manifest.version, 1)
  assert.deepEqual(Object.keys(manifest).sort(), ['commit', 'created', 'files', 'lockfile_sha256', 'repo', 'site', 'version', 'workflow_sha'])
  assert.ok(Object.values(manifest.files).every((e) => Object.keys(e).sort().join() === 'sha256,size'), "a commit's own build reuses nothing")
  assert.equal(manifest.workflow_sha, '2'.repeat(40))
  assert.equal(manifest.lockfile_sha256, '3'.repeat(64))
  assert.ok(manifest.files['manifest.json'], "a site's own manifest.json doesn't collide with the build manifest")
  assert.equal(store.buckets.get(PREVIEW_BUCKET).get(storedKey(site, commit, '_astro/app.DQ3k2zL8.js')).cacheControl, CACHE_IMMUTABLE)

  const result = await publishPreview({ store, site, commit, files: stored.files, log: () => {} })
  assert.deepEqual({ ...result, invalidation: Boolean(result.invalidation) }, { copies: 4, deletes: 0, unchanged: 0, invalidation: true })
  assert.deepEqual(store.invalidations, [{ distributionId: PREVIEW_DISTRIBUTION, paths: ['/sites/sbmcdn-com/*'] }])
  assert.ok(store.calls.some((c) => c[0] === 'waitInvalidation'), 'waits for the cache clear')
  const preview = await store.list(PREVIEW_BUCKET, `sites/${site}/`)
  assert.deepEqual(preview.map((o) => o.key).sort(), Object.keys(site1).sort())
  await rm(buildDir, { recursive: true })
})

test('a second run for the same commit reuses the stored build and changes nothing', async () => {
  const store = memoryStore()
  const first = await storeBuild({ store, buildDir: await build(site1), ...common })
  await publishPreview({ store, site, commit, files: first.files, log: () => {} })

  // A rebuild that came out different is ignored: the stored build is what release will publish.
  const again = await storeBuild({ store, buildDir: await build({ ...site1, 'index.html': 'different' }), ...common })
  assert.equal(again.reused, true)
  assert.equal(again.manifestSha256, first.manifestSha256)
  const result = await publishPreview({ store, site, commit, files: again.files, log: () => {} })
  assert.deepEqual(result, { copies: 0, deletes: 0, unchanged: 4, invalidation: null })
  assert.equal(store.invalidations.length, 1, 'cache cleared only by the first run')
})

test('a partial earlier run is completed when the files match, and refused when they differ', async () => {
  const store = memoryStore()
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html'), '<h1>home</h1>')
  const stored = await storeBuild({ store, buildDir: await build(site1), ...common })
  assert.equal(stored.files.length, 4)

  const other = memoryStore()
  other.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html'), 'something else')
  await assert.rejects(storeBuild({ store: other, buildDir: await build(site1), ...common }), /different content/)
  assert.equal(await other.get(PREVIEW_BUCKET, manifestKey(site, commit)), null, 'no manifest for a mixed build')
})

test('a stored file that no longer matches its manifest stops the deploy', async () => {
  const store = memoryStore()
  await storeBuild({ store, buildDir: await build(site1), ...common })
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'about/index.html'), 'tampered')
  await assert.rejects(storeBuild({ store, buildDir: await build(site1), ...common }), /about\/index.html/)
})

test('publishing deletes only inside the site folder, and refuses a mass delete', async () => {
  const store = memoryStore()
  for (let i = 0; i < 40; i++) store.seed(PREVIEW_BUCKET, `sites/${site}/old-${i}.html`, `old ${i}`)
  store.seed(PREVIEW_BUCKET, 'sites/other-com/index.html', 'another site')
  const stored = await storeBuild({ store, buildDir: await build(site1), ...common })

  await assert.rejects(publishPreview({ store, site, commit, files: stored.files, log: () => {} }), /would delete 40 of 40/)
  assert.equal(store.calls.filter((c) => c[0] === 'copy').length, 0, 'nothing copied before the guard')

  const result = await publishPreview({ store, site, commit, files: stored.files, maxShare: 1, log: () => {} })
  assert.equal(result.deletes, 40)
  assert.ok(await store.get(PREVIEW_BUCKET, 'sites/other-com/index.html'), "another site's preview is untouched")
})

test('publishing replaces re-chunked hashed bundles without counting them, and logs what it left out', async () => {
  const store = memoryStore()
  // A bundler update re-chunked: 14 hashed chunks the build no longer has, beside the pages it keeps.
  for (let i = 0; i < 14; i++) store.seed(PREVIEW_BUCKET, `sites/${site}/assets/chunk${i}-B${String(i).padStart(2, '0')}x9kq_.js`, `old ${i}`)
  for (const [name, body] of Object.entries(site1)) store.seed(PREVIEW_BUCKET, `sites/${site}/${name}`, body)
  const stored = await storeBuild({ store, buildDir: await build({ ...site1, 'assets/merged-DdKRjIu7.js': 'merged' }), ...common })

  const lines = []
  const result = await publishPreview({ store, site, commit, files: stored.files, log: (l) => lines.push(l) })
  assert.equal(result.deletes, 14)
  assert.ok(lines.includes('delete guard: 14 content-hashed files replaced (not counted), 0 of 3 unhashed files deleted'), lines.join('\n'))
  const preview = await store.list(PREVIEW_BUCKET, `sites/${site}/`)
  assert.deepEqual(preview.map((o) => o.key).sort(), [...Object.keys(site1), 'assets/merged-DdKRjIu7.js'].sort())
})

test("a content rebuild is stored write-once in its run's own folder, beside the commit's first build, which it never touches", async () => {
  const store = memoryStore()
  const first = await build(site1)
  await storeBuild({ store, buildDir: first, ...common })
  const rebuilt = await build({ ...site1, 'index.html': '<h1>home, with new events</h1>', 'events/new/index.html': '<h1>new</h1>' })
  const rebuild = { run: '4242', contentSha256: 'c'.repeat(64) }
  const stored = await storeBuild({ store, buildDir: rebuilt, ...common, rebuild })
  assert.equal(stored.reused, false)
  assert.equal(stored.files.length, 5)
  const manifest = JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit, '4242'))).body)
  assert.deepEqual(manifest.rebuild, { run: '4242', content_sha256: 'c'.repeat(64) })
  assert.equal(manifest.commit, commit)
  // A content rebuild never reuses, so it stays version 1 with no keys, readable by an older release.
  assert.equal(manifest.version, 1)
  assert.ok(Object.values(manifest.files).every((e) => Object.keys(e).sort().join() === 'sha256,size'))
  assert.equal((await store.get(PREVIEW_BUCKET, storedKey(site, commit, 'index.html', '4242'))).body.toString(), '<h1>home, with new events</h1>')
  // The first build is still exactly what it was.
  assert.equal((await store.get(PREVIEW_BUCKET, storedKey(site, commit, 'index.html'))).body.toString(), '<h1>home</h1>')
  assert.equal('rebuild' in JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit))).body), false)
  // The same run again (a re-run) reuses its own rebuild.
  assert.equal((await storeBuild({ store, buildDir: rebuilt, ...common, rebuild })).reused, true)
  await rm(first, { recursive: true })
  await rm(rebuilt, { recursive: true })
})

// --- Incremental data refreshes (W-2156) ---

const listings = {
  'index.html': '<h1>500 listings</h1>',
  'listings/a/index.html': '<h1>a, $100k</h1>',
  'listings/b/index.html': '<h1>b, $200k</h1>',
  '_astro/app.DQ3k2zL8.js': 'console.log(1)',
}
const refreshOf = async (store, files, run, extra = {}) => {
  const dir = await build(files)
  const lines = []
  try {
    const stored = await storeBuild({ store, buildDir: dir, ...common, refresh: { run }, ...extra, log: (l) => lines.push(l) })
    const manifest = JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit, refreshRef(run)))).body)
    return { stored, manifest, lines }
  } finally {
    await rm(dir, { recursive: true })
  }
}
const putsUnder = (store, run) => store.calls.filter((c) => c[0] === 'put' && c[2].includes(`/refreshes/${run}/`)).map((c) => c[2])

test('a refresh with a base PUTs only the files that changed, and names the base objects for the rest', async () => {
  const store = memoryStore()
  // The first refresh of the commit has no earlier refresh: it reuses the commit's own build.
  await storeBuild({ store, buildDir: await build(listings), ...common })
  const first = await refreshOf(store, { ...listings, 'listings/a/index.html': '<h1>a, $95k</h1>', 'listings/c/index.html': '<h1>c</h1>' }, '100')
  assert.deepEqual(putsUnder(store, '100').sort(), [
    manifestKey(site, commit, refreshRef('100')),
    storedKey(site, commit, 'listings/a/index.html', refreshRef('100')),
    storedKey(site, commit, 'listings/c/index.html', refreshRef('100')),
  ].sort())
  assert.ok(first.lines.includes(`reusing 3 unchanged files from ${commit}'s own build`), first.lines.join('\n'))
  assert.ok(first.lines.includes(`storing 2 files under _builds/${site}/${commit}/refreshes/100/`), first.lines.join('\n'))
  assert.equal(first.manifest.version, 2)
  assert.equal(first.manifest.files['index.html'].key, storedKey(site, commit, 'index.html'))
  assert.equal('key' in first.manifest.files['listings/a/index.html'], false)

  // The next one's base is that refresh; what it reused from the commit's build keeps the commit's key (no chain).
  const secondFrom = store.calls.length
  const second = await refreshOf(store, { ...listings, 'listings/a/index.html': '<h1>a, $95k</h1>', 'listings/c/index.html': '<h1>c</h1>', 'index.html': '<h1>501 listings</h1>' }, '200')
  assert.deepEqual(putsUnder(store, '200').sort(), [manifestKey(site, commit, refreshRef('200')), storedKey(site, commit, 'index.html', refreshRef('200'))].sort())
  assert.ok(second.lines.includes('reusing 4 unchanged files from data refresh 100'), second.lines.join('\n'))
  const keys = Object.fromEntries(second.stored.files.map((f) => [f.path, f.key]))
  assert.deepEqual(keys, {
    '_astro/app.DQ3k2zL8.js': storedKey(site, commit, '_astro/app.DQ3k2zL8.js'),
    'index.html': storedKey(site, commit, 'index.html', refreshRef('200')),
    'listings/a/index.html': storedKey(site, commit, 'listings/a/index.html', refreshRef('100')),
    'listings/b/index.html': storedKey(site, commit, 'listings/b/index.html'),
    'listings/c/index.html': storedKey(site, commit, 'listings/c/index.html', refreshRef('100')),
  })
  // Every key is an object that really is there: the resolved key, never one that is itself a reference.
  for (const [file, key] of Object.entries(keys)) {
    const o = store.buckets.get(PREVIEW_BUCKET).get(key)
    assert.ok(o, `${file}: ${key} holds the object`)
  }
  // This refresh's own check (its calls only, not the earlier builds') covered every object its manifest names, the
  // reused ones included, each before the manifest PUT; and it found the base with one folder list.
  const calls = store.calls.slice(secondFrom)
  const manifestAt = calls.findIndex((c) => c[0] === 'put' && c[2] === manifestKey(site, commit, refreshRef('200')))
  assert.ok(manifestAt > 0)
  for (const key of Object.values(keys)) {
    const at = calls.findIndex((c) => c[0] === 'head' && c[2] === key)
    assert.ok(at >= 0 && at < manifestAt, `${key} checked before the manifest PUT`)
  }
  assert.ok(calls.some((c) => c[0] === 'folders' && c[2] === `_builds/${site}/${commit}/refreshes/`))
  assert.equal(store.calls.filter((c) => c[0] === 'list').length, 0, 'never lists the objects of old refreshes')
  // The same run again reuses its own stored refresh, as before.
  assert.equal((await refreshOf(store, listings, '200')).stored.reused, true)
})

test("a refresh reuses matching objects across actions commits and skips incomplete bases", async () => {
  const store = memoryStore()
  const none = await refreshOf(store, listings, '100')
  assert.ok(none.lines.includes(`not reusing files: no complete stored build of ${commit} yet`), none.lines.join('\n'))
  assert.equal(putsUnder(store, '100').length, 5)
  assert.equal(none.manifest.version, 1, 'a refresh that reuses nothing is still version 1')

  const changed = { ...listings, 'index.html': 'updated' }
  const other = await refreshOf(store, changed, '200', { workflowSha: '9'.repeat(40) })
  assert.ok(other.lines.includes('reusing 3 files from data refresh 100 (stored by actions 2222222; headers checked), uploading 0 whose headers changed'))
  assert.deepEqual(putsUnder(store, '200'), [storedKey(site, commit, 'index.html', refreshRef('200')), manifestKey(site, commit, refreshRef('200'))])
  assert.equal(other.manifest.version, 2)
  for (const file of Object.keys(listings).filter((p) => p !== 'index.html')) {
    assert.equal(other.manifest.files[file].key, storedKey(site, commit, file, refreshRef('100')))
  }

  // A newer run that stopped before its manifest is no base; the newest complete one with this actions commit is.
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html', refreshRef('300')), 'half')
  const next = await refreshOf(store, changed, '400', { workflowSha: '9'.repeat(40) })
  assert.ok(next.lines.includes('reusing 4 unchanged files from data refresh 200'), next.lines.join('\n'))
  assert.equal(putsUnder(store, '400').length, 1, 'only the manifest')
  // Run ids sort as numbers, not strings: 1000 is newer than 400.
  await refreshOf(store, { ...listings, 'index.html': 'x' }, '1000', { workflowSha: '9'.repeat(40) })
  const later = await refreshOf(store, { ...listings, 'index.html': 'x' }, '1001', { workflowSha: '9'.repeat(40) })
  assert.ok(later.lines.includes('reusing 4 unchanged files from data refresh 1000'), later.lines.join('\n'))

  // Any number of newer runs that stopped early are passed over: the base is still the newest complete refresh, not
  // the commit's own build and not a full store.
  for (const r of ['2000', '2001', '2002', '2003', '2004']) store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html', refreshRef(r)), 'half')
  const past = await refreshOf(store, { ...listings, 'index.html': 'x' }, '3000', { workflowSha: '9'.repeat(40) })
  assert.ok(past.lines.includes('reusing 4 unchanged files from data refresh 1001'), past.lines.join('\n'))
  assert.equal(putsUnder(store, '3000').length, 1, 'only the manifest')
})

test('a refresh uploads a base object whose cache policy changed', async () => {
  const store = memoryStore()
  await refreshOf(store, listings, '100')
  const file = 'index.html'
  store.buckets.get(PREVIEW_BUCKET).get(storedKey(site, commit, file, refreshRef('100'))).cacheControl = 'no-store-old'
  const other = await refreshOf(store, listings, '200', { workflowSha: '9'.repeat(40) })
  assert.deepEqual(putsUnder(store, '200'), [storedKey(site, commit, file, refreshRef('200')), manifestKey(site, commit, refreshRef('200'))])
  assert.ok(other.lines.includes('reusing 3 files from data refresh 100 (stored by actions 2222222; headers checked), uploading 1 whose headers changed'))
})

test("a refresh whose reused object fails the check writes no manifest, so no later refresh takes it as a base", async () => {
  const store = memoryStore()
  await storeBuild({ store, buildDir: await build(listings), ...common })
  // The commit's build object listings/b went bad after its manifest was written.
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'listings/b/index.html'), 'tampered')
  await assert.rejects(refreshOf(store, listings, '100'), /listings\/b\/index\.html/)
  assert.equal(await store.get(PREVIEW_BUCKET, manifestKey(site, commit, refreshRef('100'))), null, 'no manifest for a build that failed its check')
  const manifestPut = store.calls.findIndex((c) => c[0] === 'put' && c[2] === manifestKey(site, commit, refreshRef('100')))
  assert.equal(manifestPut, -1)

  // The next refresh doesn't inherit the bad reference from run 100: its base is the commit's own build again, and
  // it fails the same way rather than storing a manifest that names the bad object.
  await assert.rejects(refreshOf(store, listings, '200'), /listings\/b\/index\.html/)
  assert.equal(await store.get(PREVIEW_BUCKET, manifestKey(site, commit, refreshRef('200'))), null)
})

test("a refresh checks its objects before its manifest, once, and checks another run's manifest if that one won", async () => {
  const store = memoryStore()
  await storeBuild({ store, buildDir: await build(listings), ...common })
  const before = store.calls.length
  await refreshOf(store, { ...listings, 'index.html': 'changed' }, '100')
  const calls = store.calls.slice(before)
  const manifestAt = calls.findIndex((c) => c[0] === 'put' && c[2] === manifestKey(site, commit, refreshRef('100')))
  const heads = calls.map((c, i) => [c, i]).filter(([c]) => c[0] === 'head')
  assert.ok(heads.every(([, i]) => i > calls.findIndex((c) => c[0] === 'put')), 'same workflow skips header HEADs before upload')
  assert.equal(heads.length, 4, 'one HEAD per file, none repeated after the manifest')
  assert.ok(heads.every(([, i]) => i < manifestAt), 'every HEAD before the manifest PUT')

  // Another attempt of the same run wrote its manifest between this run's check and its write: that manifest is the
  // one used, so it is checked too, and a bad object it names stops the run.
  const race = memoryStore()
  await storeBuild({ store: race, buildDir: await build(listings), ...common })
  const putIfAbsent = race.putIfAbsent.bind(race)
  const theirs = manifestKey(site, commit, refreshRef('100'))
  race.putIfAbsent = async (b, key, body, opts) => {
    if (key === theirs) {
      const other = JSON.parse(body)
      other.created = '2000-01-01T00:00:00.000Z'
      race.seed(b, key, `${JSON.stringify(other, null, 2)}\n`)
      race.seed(PREVIEW_BUCKET, storedKey(site, commit, 'listings/b/index.html'), 'tampered')
    }
    return putIfAbsent(b, key, body, opts)
  }
  await assert.rejects(refreshOf(race, listings, '100'), /listings\/b\/index\.html/)
})

test("a refresh's check fails on a reused object that doesn't match, and a commit's own build or content rebuild never looks for a base", async () => {
  const store = memoryStore()
  await refreshOf(store, listings, '100')
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'listings/b/index.html', refreshRef('100')), 'tampered')
  // The manifest's entry still says what it was stored as, so the reuse is decided on it, and the check catches the bytes.
  await assert.rejects(refreshOf(store, listings, '200'), /stored listings\/b\/index\.html is \d+ bytes; the manifest says|doesn't match its manifest hash/)

  const plain = memoryStore()
  await storeBuild({ store: plain, buildDir: await build(listings), ...common, rebuild: { run: '4242', contentSha256: null } })
  await storeBuild({ store: plain, buildDir: await build(listings), ...common, commit: '5'.repeat(40) })
  assert.equal(plain.calls.filter((c) => c[0] === 'folders').length, 0)
  assert.equal(plain.calls.filter((c) => c[0] === 'put').length, 10, 'every file and the manifest, twice')
  const plainManifests = plain.calls.filter((c) => c[0] === 'put' && c[2].endsWith('/manifest.json')).map((c) => c[2])
  assert.equal(plainManifests.length, 2)
  for (const key of plainManifests) assert.equal(JSON.parse((await plain.get(PREVIEW_BUCKET, key)).body).version, 1, key)
})

test("the S3 store's folders(): one delimiter list per page, names without the prefix or slash", async () => {
  const { awsStore } = await import('./lib/aws.mjs')
  const sent = []
  const prefix = `_builds/${site}/${commit}/refreshes/`
  const pages = [
    { CommonPrefixes: [{ Prefix: `${prefix}100/` }, { Prefix: `${prefix}200/` }], IsTruncated: true, NextContinuationToken: 't2' },
    { CommonPrefixes: [{ Prefix: `${prefix}1000/` }], IsTruncated: false },
  ]
  const store = awsStore({ s3: { send: async (cmd) => (sent.push(cmd.input), pages[sent.length - 1]) }, cloudfront: {} })
  assert.deepEqual(await store.folders(PREVIEW_BUCKET, prefix), ['100', '200', '1000'])
  assert.deepEqual(sent, [
    { Bucket: PREVIEW_BUCKET, Prefix: prefix, Delimiter: '/', ContinuationToken: undefined },
    { Bucket: PREVIEW_BUCKET, Prefix: prefix, Delimiter: '/', ContinuationToken: 't2' },
  ])
})

test('a preview feed publishes its build to the preview from the runner and stores nothing', async () => {
  const store = memoryStore()
  const dir = await build(site1)
  const result = await publishFeedPreview({ store, site, commit, buildDir: dir, log: () => {} })
  assert.equal(result.copies, 4)
  const page = await store.get(PREVIEW_BUCKET, `sites/${site}/index.html`)
  assert.equal(page.body.toString(), '<h1>home</h1>')
  assert.equal(store.buckets.get(PREVIEW_BUCKET).get(`sites/${site}/index.html`).contentType, 'text/html; charset=utf-8')
  assert.equal(store.buckets.get(PREVIEW_BUCKET).get(`sites/${site}/_astro/app.DQ3k2zL8.js`).cacheControl, CACHE_IMMUTABLE)
  assert.deepEqual([...store.buckets.get(PREVIEW_BUCKET).keys()].filter((k) => k.startsWith('_builds/')), [])
  assert.equal(store.calls.filter((c) => c[0] === 'put' || c[0] === 'copy').length, 0, 'no write-once store and no copy')
  assert.ok(store.calls.some((c) => c[0] === 'waitInvalidation'))

  const before = store.calls.length
  const again = await publishFeedPreview({ store, site, commit, buildDir: dir, log: () => {} })
  assert.deepEqual([again.copies, again.deletes, again.invalidation], [0, 0, null])
  assert.equal(store.calls.slice(before).filter((c) => c[0] === 'overwrite' || c[0] === 'invalidate').length, 0)
  await rm(dir, { recursive: true })
})

test('a preview feed refuses a mass delete, and its store never overwrites a stored build', async () => {
  const store = memoryStore()
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`page-${i}/index.html`, `<p>${i}</p>`]))
  const full = await build(many)
  await publishFeedPreview({ store, site, commit, buildDir: full, log: () => {} })
  const small = await build({ 'index.html': '<h1>home</h1>' })
  await assert.rejects(publishFeedPreview({ store, site, commit, buildDir: small, log: () => {} }), /delete/i)
  const body = Buffer.from('x')
  await assert.rejects(store.put(PREVIEW_BUCKET, storedKey(site, commit, 'index.html'), body, { sha256: hashes(body).sha256 }), { name: 'AccessDenied' })
  await rm(full, { recursive: true })
  await rm(small, { recursive: true })
})
