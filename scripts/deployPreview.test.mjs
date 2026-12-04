// A dry run of deploy-preview's storing and publishing against a temp build folder and an in-memory S3.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { publishPreview, storeBuild } from './deployPreview.mjs'
import { manifestKey, PREVIEW_BUCKET, PREVIEW_DISTRIBUTION, refreshRef, storedKey } from './lib/build.mjs'
import { CACHE_IMMUTABLE } from './lib/files.mjs'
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
  assert.equal(manifest.version, 2)
  assert.ok(Object.values(manifest.files).every((e) => !('key' in e)), "a commit's own build reuses nothing")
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
  // The check covered every object the manifest names, the reused ones included, and found the base with one folder list.
  const heads = store.calls.filter((c) => c[0] === 'head').map((c) => c[2])
  for (const key of Object.values(keys)) assert.ok(heads.includes(key), key)
  assert.ok(store.calls.some((c) => c[0] === 'folders' && c[2] === `_builds/${site}/${commit}/refreshes/`))
  assert.equal(store.calls.filter((c) => c[0] === 'list').length, 0, 'never lists the objects of old refreshes')
  // The same run again reuses its own stored refresh, as before.
  assert.equal((await refreshOf(store, listings, '200')).stored.reused, true)
})

test("a refresh reuses nothing from a base another actions commit stored, or when there's no base, and skips a run that never finished", async () => {
  const store = memoryStore()
  const none = await refreshOf(store, listings, '100')
  assert.ok(none.lines.includes(`not reusing files: no complete stored build of ${commit} yet`), none.lines.join('\n'))
  assert.equal(putsUnder(store, '100').length, 5)

  // Stored by another actions commit: its objects may carry other header rules, so everything is stored again.
  const other = await refreshOf(store, listings, '200', { workflowSha: '9'.repeat(40) })
  assert.ok(other.lines.includes(`not reusing files: data refresh 100 was stored by actions ${'2'.repeat(40)}, not ${'9'.repeat(40)}`), other.lines.join('\n'))
  assert.equal(putsUnder(store, '200').length, 5)
  assert.ok(Object.values(other.manifest.files).every((e) => !('key' in e)))

  // A newer run that stopped before its manifest is no base; the newest complete one with this actions commit is.
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html', refreshRef('300')), 'half')
  const next = await refreshOf(store, listings, '400', { workflowSha: '9'.repeat(40) })
  assert.ok(next.lines.includes('reusing 4 unchanged files from data refresh 200'), next.lines.join('\n'))
  assert.equal(putsUnder(store, '400').length, 1, 'only the manifest')
  // Run ids sort as numbers, not strings: 1000 is newer than 400.
  await refreshOf(store, { ...listings, 'index.html': 'x' }, '1000', { workflowSha: '9'.repeat(40) })
  const later = await refreshOf(store, { ...listings, 'index.html': 'x' }, '1001', { workflowSha: '9'.repeat(40) })
  assert.ok(later.lines.includes('reusing 4 unchanged files from data refresh 1000'), later.lines.join('\n'))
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
