// Releasing incremental data refreshes (C3186, W-2156): release from a version 2 manifest downloads only what live
// lacks, a version 1 build releases exactly as before, rollback across a chain of refreshes, a bad reused object, and
// the commit's own build and content rebuilds keeping their old store order. S3 in memory.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { storeBuild } from './deployPreview.mjs'
import { manifestKey, PREVIEW_BUCKET, refreshRef, storedKey } from './lib/build.mjs'
import { hashes } from './lib/files.mjs'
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
const { 'listings/7/index.html': _gone, ...without7 } = listings(20, [3, 5])
const builds = {
  own: code,
  100: { ...code, ...listings(20) },
  101: { ...code, ...listings(20, [3]), 'listings/20/index.html': '<h1>new</h1>' },
  102: { ...code, ...without7, 'listings/20/index.html': '<h1>new</h1>' },
}

const dirs = []
async function build(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'refresh-release-'))
  dirs.push(dir)
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await writeFile(path.join(dir, name), body)
  }
  return dir
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))))

async function chain(store) {
  await storeBuild({ store, ...common, workflowSha: '4'.repeat(40), buildDir: await build(builds.own) })
  for (const run of ['100', '101', '102']) await storeBuild({ store, ...common, refresh: { run }, buildDir: await build(builds[run]) })
}
const manifestOf = async (store, ref) => JSON.parse((await store.get(PREVIEW_BUCKET, manifestKey(site, commit, ref))).body)
const fileGets = (store, mark) => store.calls.slice(mark).filter((c) => c[0] === 'get' && c[1] === PREVIEW_BUCKET && !c[2].endsWith('/manifest.json'))
const copies = (store, mark) => store.calls.slice(mark).filter((c) => c[0] === 'copy')
const publish = (store, ref) => publishLive({ store, site, repo, commit, rebuild: ref, distributionId: 'ELIVE', maxShare: 1, ...quiet })
async function liveIs(store, files) {
  const objects = await store.list(live, '')
  assert.deepEqual(objects.map((o) => o.key).sort(), Object.keys(files).sort())
  for (const o of objects) assert.equal((await store.get(live, o.key)).body.toString(), files[o.key], o.key)
}

test("a reusing refresh's version 2 manifest gives every file's MD5; a version 1 manifest is unchanged", async () => {
  const store = memoryStore()
  await chain(store)
  const m = await manifestOf(store, refreshRef('102'))
  assert.equal(m.version, 2)
  for (const [p, f] of Object.entries(m.files)) assert.equal(f.md5, hashes(Buffer.from(builds[102][p])).md5, p)
  for (const e of Object.values((await manifestOf(store, null)).files)) assert.deepEqual(Object.keys(e).sort(), ['sha256', 'size'])
})

test('release from a version 2 manifest downloads and copies only what live lacks, each checked', async () => {
  const store = memoryStore()
  await chain(store)
  await publish(store, refreshRef('101'))

  const mark = store.calls.length
  const r = await publish(store, refreshRef('102'))
  // 102 changed listing 5 and dropped listing 7: one download, one copy, one delete.
  assert.deepEqual(fileGets(store, mark).map((c) => c[2]), [storedKey(site, commit, 'listings/5/index.html', refreshRef('102'))])
  assert.deepEqual(copies(store, mark).map((c) => [c[1], c[3]]), [[`${PREVIEW_BUCKET}/${storedKey(site, commit, 'listings/5/index.html', refreshRef('102'))}`, 'listings/5/index.html']])
  assert.deepEqual([r.copies, r.deletes, r.unchanged], [1, 1, 23])
  await liveIs(store, builds[102])
  assert.equal(r.files.length, 24, 'the live checks get the whole build')
  assert.equal(r.files.find((f) => f.path === 'index.html').sha256, hashes(Buffer.from(code['index.html'])).sha256)

  // Nothing changed: nothing downloaded, nothing copied.
  const again = store.calls.length
  assert.equal((await publish(store, refreshRef('102'))).unchanged, 24)
  assert.deepEqual([fileGets(store, again).length, copies(store, again).length], [0, 0])
})

test('release from a version 1 build downloads every file, as it always did', async () => {
  const store = memoryStore()
  await storeBuild({ store, ...common, buildDir: await build(code) })
  for (const [name, body] of Object.entries(code)) store.seed(live, name, name === 'index.html' ? 'old home' : body)
  const mark = store.calls.length
  const r = await publish(store, null)
  assert.equal(fileGets(store, mark).length, 4, 'every file, though live already has three')
  assert.deepEqual(copies(store, mark).map((c) => c[1]), [`${PREVIEW_BUCKET}/${storedKey(site, commit, 'index.html')}`])
  assert.deepEqual([r.copies, r.unchanged], [1, 3])
  await liveIs(store, code)
})

test('rollback across a chain of refreshes publishes each build exactly, from wherever its objects are', async () => {
  const store = memoryStore()
  await chain(store)
  await publish(store, refreshRef('102'))

  // Back two refreshes: 100 has listing 7 again and the old 3 and 5, and no listing 20.
  let mark = store.calls.length
  const back = await publish(store, refreshRef('100'))
  await liveIs(store, builds[100])
  assert.deepEqual([back.copies, back.deletes], [3, 1])
  assert.equal(fileGets(store, mark).length, 3)

  // Back to the commit's own build (version 1): every file downloaded, every listing deleted.
  await publish(store, null)
  await liveIs(store, code)

  // Forward again: the listings come from three refresh folders, each one downloaded and checked before any copy.
  mark = store.calls.length
  await publish(store, refreshRef('102'))
  await liveIs(store, builds[102])
  assert.deepEqual([...new Set(copies(store, mark).map((c) => c[1].match(/refreshes\/(\d+)\//)?.[1]))].sort(), ['100', '101', '102'])
  assert.equal(fileGets(store, mark).length, copies(store, mark).length)
})

test('a missing or altered reused object fails the release loudly, before anything is written to live', async () => {
  for (const damage of ['missing', 'altered']) {
    const store = memoryStore()
    await chain(store)
    await publish(store, null)
    const before = [...store.buckets.get(live)].map(([k, o]) => [k, o.body.toString()])
    // 102 reuses refresh 100's listing 0. Write-once forbids changing it; the test goes around S3.
    const key = storedKey(site, commit, 'listings/0/index.html', refreshRef('100'))
    assert.equal((await manifestOf(store, refreshRef('102'))).files['listings/0/index.html'].key, key)
    if (damage === 'missing') store.buckets.get(PREVIEW_BUCKET).delete(key)
    else store.seed(PREVIEW_BUCKET, key, '<h1>listing 0, tampered</h1>')
    const mark = store.calls.length
    await assert.rejects(publish(store, refreshRef('102')), damage === 'missing' ? /stored build is missing listings\/0\/index.html/ : /stored listings\/0\/index.html doesn't match the manifest/)
    assert.equal(store.calls.slice(mark).filter((c) => ['copy', 'delete', 'invalidate'].includes(c[0])).length, 0, damage)
    assert.deepEqual([...store.buckets.get(live)].map(([k, o]) => [k, o.body.toString()]), before, `${damage}: live untouched`)
  }
})

test("a commit's own build and a content rebuild keep the old order: manifest written and read back, then checked", async () => {
  for (const extra of [{}, { rebuild: { run: '4242', contentSha256: null } }]) {
    const store = memoryStore()
    await storeBuild({ store, ...common, ...extra, buildDir: await build(code) })
    const key = manifestKey(site, commit, extra.rebuild?.run ?? null)
    const manifestAt = store.calls.findIndex((c) => c[0] === 'put' && c[2] === key)
    const heads = store.calls.map((c, i) => [c, i]).filter(([c]) => c[0] === 'head')
    assert.equal(heads.length, 4)
    assert.ok(heads.every(([, i]) => i > manifestAt), 'every HEAD after the manifest PUT, as before')

    // A stored file that fails the check fails the run with the manifest already written, exactly as before.
    const bad = memoryStore()
    const putIfAbsent = bad.putIfAbsent.bind(bad)
    bad.putIfAbsent = async (b, k, body, opts) => {
      const r = await putIfAbsent(b, k, body, opts)
      if (k === key) bad.seed(PREVIEW_BUCKET, storedKey(site, commit, 'about/index.html', extra.rebuild?.run ?? null), 'tampered')
      return r
    }
    await assert.rejects(storeBuild({ store: bad, ...common, ...extra, buildDir: await build(code) }), /about\/index.html/)
    assert.ok(await bad.get(PREVIEW_BUCKET, key), 'the manifest was written before the check, as before')
  }
})
