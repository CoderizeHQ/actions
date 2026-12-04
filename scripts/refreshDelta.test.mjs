// A data refresh stores only what changed (C3186; lib/build.mjs, "The manifest"): deploy-preview's store against a
// temp build folder, release's publish from the manifest, old version 1 builds, rollback across a chain of refreshes,
// and a bad reference. S3 in memory.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'

import { findBase, storeBuild } from './deployPreview.mjs'
import { awsStore } from './lib/aws.mjs'
import { manifestKey, PREVIEW_BUCKET, refreshRef, storedKey } from './lib/build.mjs'
import { CACHE_IMMUTABLE, CACHE_SHORT, cacheControlFor, contentTypeFor, hashes } from './lib/files.mjs'
import { memoryStore } from './lib/memoryStore.mjs'
import { publishLive } from './release.mjs'

const site = 'lapeerrealty-com'
const repo = 'CoderizeHQ/lapeerrealty-com-mono'
const commit = '1'.repeat(40)
const live = `coderizehq-live-${site}`
const quiet = { log: () => {} }
const common = { site, repo, commit, workflowSha: '2'.repeat(40), lockfileSha256: '3'.repeat(64), ...quiet }

// The commit's own build (built with no secrets: no listings), then the feed's listings in each refresh.
const code = {
  'index.html': '<h1>Lapeer Realty</h1>',
  'robots.txt': 'User-agent: *\nAllow: /\n',
  '_astro/app.DQ3k2zL8.js': 'console.log(1)',
  'about/index.html': '<h1>about</h1>',
}
const listings = (n, changed = []) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`listings/${i}/index.html`, `<h1>listing ${i}${changed.includes(i) ? ', price cut' : ''}</h1>`]))

const dirs = []
async function build(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'refresh-delta-'))
  dirs.push(dir)
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await writeFile(path.join(dir, name), body)
  }
  return dir
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))))

const manifestOf = async (store, ref = null) => JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit, ref))).body)
const since = (store, mark, kind, bucket = PREVIEW_BUCKET) => store.calls.slice(mark).filter((c) => c[0] === kind && c[1] === bucket)
const copies = (store, mark) => store.calls.slice(mark).filter((c) => c[0] === 'copy')
const buildGets = (store, mark) => since(store, mark, 'get').filter((c) => !c[2].endsWith('/manifest.json'))

// The commit's first build, as deploy-preview stores it on push, and three refreshes, each changing a little.
async function chain(store) {
  await storeBuild({ store, ...common, buildDir: await build(code) })
  await storeBuild({ store, ...common, refresh: { run: '100' }, buildDir: await build({ ...code, ...listings(20) }) })
  await storeBuild({ store, ...common, refresh: { run: '101' }, buildDir: await build({ ...code, ...listings(20, [3]), 'listings/20/index.html': '<h1>new</h1>' }) })
  const { 'listings/7/index.html': _gone, ...without7 } = listings(20, [3, 5])
  await storeBuild({ store, ...common, refresh: { run: '102' }, buildDir: await build({ ...code, ...without7, 'listings/20/index.html': '<h1>new</h1>' }) })
}

test('a refresh stores only the files that differ from its base, and a manifest listing every file', async () => {
  const store = memoryStore()
  await storeBuild({ store, ...common, buildDir: await build(code) })

  // The first refresh's base is the commit's own build: only the listings are new.
  let mark = store.calls.length
  const first = await storeBuild({ store, ...common, refresh: { run: '100' }, buildDir: await build({ ...code, ...listings(20) }) })
  assert.equal(first.stored, 20)
  assert.equal(since(store, mark, 'put').length, 21, 'the 20 listings and the manifest')
  const m100 = await manifestOf(store, refreshRef('100'))
  assert.equal(Object.keys(m100.files).length, 24, 'the manifest lists the whole build')
  assert.deepEqual(m100.base, { key: manifestKey(site, commit), sha256: hashes((await store.get(PREVIEW_BUCKET, manifestKey(site, commit))).body).sha256 })
  assert.equal(m100.files['index.html'].key, storedKey(site, commit, 'index.html'))
  assert.equal(m100.files['listings/0/index.html'].key, storedKey(site, commit, 'listings/0/index.html', refreshRef('100')))
  for (const [p, f] of Object.entries(m100.files)) {
    const body = Buffer.from({ ...code, ...listings(20) }[p])
    assert.deepEqual([f.sha256, f.md5, f.size, f.content_type, f.cache_control], [hashes(body).sha256, hashes(body).md5, body.length, contentTypeFor(p), cacheControlFor(p)], p)
  }
  assert.equal(m100.files['_astro/app.DQ3k2zL8.js'].cache_control, CACHE_IMMUTABLE)
  // Only what this run stored is checked in S3; the commit's own files were checked when it stored them.
  assert.deepEqual(since(store, mark, 'head').map((c) => c[2]).sort(), Object.keys(listings(20)).map((p) => storedKey(site, commit, p, refreshRef('100'))).sort())

  // The next refresh's base is that refresh: one listing changed and one is new, so two files and the manifest.
  mark = store.calls.length
  const second = await storeBuild({ store, ...common, refresh: { run: '101' }, buildDir: await build({ ...code, ...listings(20, [3]), 'listings/20/index.html': '<h1>new</h1>' }) })
  assert.equal(second.stored, 2)
  const puts = since(store, mark, 'put').map((c) => c[2])
  assert.equal(puts.pop(), manifestKey(site, commit, refreshRef('101')), 'manifest written last')
  assert.deepEqual(puts.sort(), [
    storedKey(site, commit, 'listings/20/index.html', refreshRef('101')),
    storedKey(site, commit, 'listings/3/index.html', refreshRef('101')),
  ])
  assert.equal(since(store, mark, 'head').length, 2)
  const m101 = await manifestOf(store, refreshRef('101'))
  assert.equal(m101.base.key, manifestKey(site, commit, refreshRef('100')))
  assert.equal(Object.keys(m101.files).length, 25)
  // Each unchanged file stays where its bytes were first stored, however far back.
  assert.equal(m101.files['index.html'].key, storedKey(site, commit, 'index.html'))
  assert.equal(m101.files['listings/0/index.html'].key, storedKey(site, commit, 'listings/0/index.html', refreshRef('100')))
  assert.equal(m101.files['listings/3/index.html'].key, storedKey(site, commit, 'listings/3/index.html', refreshRef('101')))
  assert.equal(second.files.length, 25)
  assert.ok(second.files.every((f) => f.etag === m101.files[f.path].md5))

  // A re-run of the same refresh reuses its manifest and checks only its own two files again.
  mark = store.calls.length
  const again = await storeBuild({ store, ...common, refresh: { run: '101' }, buildDir: await build(code) })
  assert.equal(again.reused, true)
  assert.equal(again.manifestSha256, second.manifestSha256)
  assert.equal(since(store, mark, 'head').length, 2)
  assert.equal(since(store, mark, 'put').length, 0)

  // A commit's own build and a content rebuild still store every file.
  const rebuilt = await storeBuild({ store, ...common, rebuild: { run: '4242', contentSha256: null }, buildDir: await build(code) })
  assert.equal(rebuilt.stored, 4)
})

test('the base: the newest other refresh with a manifest, else the commit\'s own build, else none', async () => {
  const store = memoryStore()
  assert.equal(await findBase({ store, bucket: PREVIEW_BUCKET, site, repo, commit, run: '200', ...quiet }), null)
  await storeBuild({ store, ...common, buildDir: await build(code) })
  assert.equal((await findBase({ store, bucket: PREVIEW_BUCKET, site, repo, commit, run: '200', ...quiet })).key, manifestKey(site, commit))
  await storeBuild({ store, ...common, refresh: { run: '99' }, buildDir: await build(code) })
  await storeBuild({ store, ...common, refresh: { run: '100' }, buildDir: await build(code) })
  // A newer run that stopped before its manifest (files, no manifest) is skipped; so is this run's own folder.
  store.seed(PREVIEW_BUCKET, storedKey(site, commit, 'index.html', refreshRef('150')), 'half a refresh')
  const lines = []
  assert.equal((await findBase({ store, bucket: PREVIEW_BUCKET, site, repo, commit, run: '200', log: (l) => lines.push(l) })).key, manifestKey(site, commit, refreshRef('100')))
  assert.equal((await findBase({ store, bucket: PREVIEW_BUCKET, site, repo, commit, run: '100', ...quiet })).key, manifestKey(site, commit, refreshRef('99')))
  // Run ids compare as numbers, not text.
  await storeBuild({ store, ...common, refresh: { run: '1000' }, buildDir: await build(code) })
  assert.equal((await findBase({ store, bucket: PREVIEW_BUCKET, site, repo, commit, run: '200', ...quiet })).key, manifestKey(site, commit, refreshRef('1000')))
  // A manifest for another repo is never a base.
  const other = memoryStore()
  await storeBuild({ store: other, ...common, repo: 'CoderizeHQ/other', buildDir: await build(code) })
  assert.equal(await findBase({ store: other, bucket: PREVIEW_BUCKET, site, repo, commit, run: '200', log: (l) => lines.push(l) }), null)
  assert.match(lines.at(-1), /not reusing files from .*manifest is for repo CoderizeHQ\/other/)
})

test("a version 1 base (stored before version 2) is reused file by file only where S3 says its bytes and headers match", async () => {
  const store = memoryStore()
  // The commit's own build as 1.15.2 stored it: a version 1 manifest, the files with the headers of the day. The
  // script was then cached for a year, and so was an image whose name only looked hashed (1.15.2 changed that rule).
  const old = { ...code, '_astro/hero-1920x1080.jpg': 'jpeg' }
  const manifest = { version: 1, site, repo, commit, workflow_sha: '2'.repeat(40), lockfile_sha256: '3'.repeat(64), created: 'x', files: {} }
  for (const [name, body] of Object.entries(old)) {
    const cacheControl = name.startsWith('_astro/') ? CACHE_IMMUTABLE : CACHE_SHORT
    store.seed(PREVIEW_BUCKET, storedKey(site, commit, name), body, { contentType: contentTypeFor(name), cacheControl })
    manifest.files[name] = { size: Buffer.byteLength(body), sha256: hashes(Buffer.from(body)).sha256 }
  }
  store.seed(PREVIEW_BUCKET, manifestKey(site, commit), JSON.stringify(manifest))

  const mark = store.calls.length
  const r = await storeBuild({ store, ...common, refresh: { run: '100' }, buildDir: await build({ ...old, ...listings(3) }) })
  // Asked of S3 once each: the five files the manifest says are the same.
  assert.equal(since(store, mark, 'head').filter((c) => !c[2].includes('/refreshes/')).length, 5)
  const m = await manifestOf(store, refreshRef('100'))
  assert.equal(m.files['index.html'].key, storedKey(site, commit, 'index.html'))
  assert.equal(m.files['_astro/app.DQ3k2zL8.js'].key, storedKey(site, commit, '_astro/app.DQ3k2zL8.js'))
  // The image's stored header is a year; today's rule says 5 minutes, so it's stored again with that.
  assert.equal(m.files['_astro/hero-1920x1080.jpg'].key, storedKey(site, commit, '_astro/hero-1920x1080.jpg', refreshRef('100')))
  assert.equal(m.files['_astro/hero-1920x1080.jpg'].cache_control, CACHE_SHORT)
  assert.equal(r.stored, 4)
})

// Publishes one stored build to live, as release's publish does.
const publish = (store, ref) => publishLive({ store, site, repo, commit, rebuild: ref, distributionId: 'ELIVE', maxShare: 1, ...quiet })
async function liveMatches(store, files) {
  const objects = await store.list(live, '')
  assert.deepEqual(objects.map((o) => o.key).sort(), Object.keys(files).sort())
  for (const o of objects) assert.equal((await store.get(live, o.key)).body.toString(), files[o.key], o.key)
}

test('release from a manifest downloads and copies only what live lacks, each checked against the manifest', async () => {
  const store = memoryStore()
  await chain(store)
  await publish(store, refreshRef('101'))

  const mark = store.calls.length
  const r = await publish(store, refreshRef('102'))
  // 102 changed listing 5 and dropped listing 7: one download, one copy, one delete.
  assert.deepEqual(buildGets(store, mark).map((c) => c[2]), [storedKey(site, commit, 'listings/5/index.html', refreshRef('102'))])
  assert.deepEqual(copies(store, mark).map((c) => [c[1], c[3]]), [[`${PREVIEW_BUCKET}/${storedKey(site, commit, 'listings/5/index.html', refreshRef('102'))}`, 'listings/5/index.html']])
  assert.deepEqual([r.copies, r.deletes, r.unchanged], [1, 1, 23])
  const { 'listings/7/index.html': _gone, ...without7 } = listings(20, [3, 5])
  await liveMatches(store, { ...code, ...without7, 'listings/20/index.html': '<h1>new</h1>' })
  // What publish hands the live checks is the whole build, with the manifest's hashes.
  assert.equal(r.files.length, 24)
  assert.equal(r.files.find((f) => f.path === 'index.html').sha256, hashes(Buffer.from(code['index.html'])).sha256)

  // Nothing changed: nothing downloaded, nothing copied.
  const quietMark = store.calls.length
  const same = await publish(store, refreshRef('102'))
  assert.deepEqual([buildGets(store, quietMark).length, copies(store, quietMark).length, same.unchanged], [0, 0, 24])
})

test('release from a version 1 build (stored before version 2) downloads every file, as it always did', async () => {
  const store = memoryStore()
  const manifest = { version: 1, site, repo, commit, workflow_sha: '2'.repeat(40), lockfile_sha256: '3'.repeat(64), created: 'x', files: {} }
  for (const [name, body] of Object.entries(code)) {
    store.seed(PREVIEW_BUCKET, storedKey(site, commit, name), body)
    manifest.files[name] = { size: Buffer.byteLength(body), sha256: hashes(Buffer.from(body)).sha256 }
  }
  store.seed(PREVIEW_BUCKET, manifestKey(site, commit), JSON.stringify(manifest))
  for (const [name, body] of Object.entries(code)) if (name !== 'index.html') store.seed(live, name, body)
  store.seed(live, 'index.html', 'old home')

  const mark = store.calls.length
  const r = await publish(store, null)
  assert.equal(buildGets(store, mark).length, 4, 'every file, though live has three already')
  assert.deepEqual(copies(store, mark).map((c) => c[1]), [`${PREVIEW_BUCKET}/${storedKey(site, commit, 'index.html')}`])
  assert.deepEqual([r.copies, r.unchanged], [1, 3])
  await liveMatches(store, code)
})

test('rollback across a chain of refreshes: any stored build publishes exactly, from wherever its files are', async () => {
  const store = memoryStore()
  await chain(store)
  await publish(store, refreshRef('102'))

  // Back two refreshes: 100 has listing 7 again, and the old 3 and 5; no listing 20.
  let mark = store.calls.length
  const back = await publish(store, refreshRef('100'))
  await liveMatches(store, { ...code, ...listings(20) })
  assert.deepEqual([back.copies, back.deletes], [3, 1])
  assert.equal(buildGets(store, mark).length, 3)
  for (const c of copies(store, mark)) assert.match(c[1], /\/refreshes\/100\/files\/listings\/(3|5|7)\//)

  // Back to the commit's own build (what a release without its feed data would publish): every listing goes.
  await publish(store, null)
  await liveMatches(store, code)

  // Forward again to the newest refresh: the listings come from three different folders, all checked.
  mark = store.calls.length
  await publish(store, refreshRef('102'))
  const { 'listings/7/index.html': _gone, ...without7 } = listings(20, [3, 5])
  await liveMatches(store, { ...code, ...without7, 'listings/20/index.html': '<h1>new</h1>' })
  const folders = new Set(copies(store, mark).map((c) => c[1].match(/refreshes\/(\d+)\//)?.[1]))
  assert.deepEqual([...folders].sort(), ['100', '101', '102'])
  assert.equal(buildGets(store, mark).length, copies(store, mark).length)
})

test("the AWS calls: a refresh's runs are listed by folder, every page; HEAD gives the stored headers", async () => {
  const sent = []
  const pages = [
    { CommonPrefixes: [{ Prefix: `_builds/${site}/${commit}/refreshes/100/` }], IsTruncated: true, NextContinuationToken: 't1' },
    { CommonPrefixes: [{ Prefix: `_builds/${site}/${commit}/refreshes/101/` }], IsTruncated: false },
  ]
  const head = { ETag: '"e"', ContentLength: 4, ChecksumSHA256: Buffer.from('d'.repeat(64), 'hex').toString('base64'), ContentType: 'text/html; charset=utf-8', CacheControl: CACHE_SHORT }
  const store = awsStore({ s3: { send: async (cmd) => (sent.push(cmd), cmd instanceof HeadObjectCommand ? head : pages.shift()) }, cloudfront: {} })
  assert.deepEqual(await store.folders(PREVIEW_BUCKET, `_builds/${site}/${commit}/refreshes/`), ['100', '101'])
  assert.ok(sent.every((c) => c instanceof ListObjectsV2Command && c.input.Delimiter === '/' && c.input.Prefix === `_builds/${site}/${commit}/refreshes/`))
  assert.equal(sent[1].input.ContinuationToken, 't1')
  assert.deepEqual(await store.head(PREVIEW_BUCKET, 'k'), { etag: '"e"', size: 4, sha256: 'd'.repeat(64), contentType: 'text/html; charset=utf-8', cacheControl: CACHE_SHORT })
})

test('a missing or corrupted earlier file fails the release loudly before anything is written to live', async () => {
  for (const damage of ['missing', 'corrupted']) {
    const store = memoryStore()
    await chain(store)
    await publish(store, null)
    const before = new Map([...store.buckets.get(live)].map(([k, o]) => [k, o.body.toString()]))
    // 102 points at refresh 100's listing 0; that object is damaged (write-once forbids it; the test bypasses S3).
    const key = storedKey(site, commit, 'listings/0/index.html', refreshRef('100'))
    if (damage === 'missing') store.buckets.get(PREVIEW_BUCKET).delete(key)
    else store.seed(PREVIEW_BUCKET, key, '<h1>listing 0, tampered</h1>')
    const mark = store.calls.length
    await assert.rejects(publish(store, refreshRef('102')), damage === 'missing' ? /stored build is missing listings\/0\/index.html \(_builds\/.*\/refreshes\/100\/files\/listings\/0\/index.html\)/ : /stored listings\/0\/index.html .* doesn't match the manifest/)
    assert.equal(store.calls.slice(mark).filter((c) => ['copy', 'delete', 'invalidate'].includes(c[0])).length, 0, damage)
    assert.deepEqual(new Map([...store.buckets.get(live)].map(([k, o]) => [k, o.body.toString()])), before, `${damage}: live untouched`)
  }

  // A manifest pointing outside the site's own stored builds is refused before any file is read.
  const store = memoryStore()
  await chain(store)
  const m = await manifestOf(store, refreshRef('102'))
  m.files['index.html'].key = `_builds/other-com/${commit}/files/index.html`
  store.buckets.get(PREVIEW_BUCKET).delete(manifestKey(site, commit, refreshRef('102')))
  store.seed(PREVIEW_BUCKET, manifestKey(site, commit, refreshRef('102')), JSON.stringify(m))
  const mark = store.calls.length
  await assert.rejects(publish(store, refreshRef('102')), /index.html's key isn't a stored build of lapeerrealty-com/)
  assert.equal(buildGets(store, mark).length, 0)
})
