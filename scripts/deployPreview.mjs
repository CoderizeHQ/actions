// deploy-preview's publish step (plan, Phase 3 "Shared workflows"; platform's site contract). Runs as the site's
// coderizehq-preview-deploy-<site> role, after the build job has built the commit without any credentials:
// 1. stores the build write-once under _builds/<site>/<commit>/ (every write is If-None-Match: *), or reuses the
//    complete build already stored for that commit, which is what release will publish;
// 2. writes manifest.json last, so a manifest means a complete build;
// 3. checks every stored file against the manifest (size and S3's own SHA-256);
//    (a data refresh, below, checks before it writes its manifest instead);
// 4. when the commit is still main's head, copies the stored build into sites/<site>/ server-side, deletes what the
//    build no longer has (refusing a mass delete), and clears the preview cache only if something changed.
//
// A content rebuild (lib/rebuild.mjs; the site's platform-written rebuild workflow, with `rebuild-commit`) builds the
// commit live runs now, not the run's own, and stores it under _builds/<site>/<commit>/rebuilds/<run>/ instead, the
// same way (write-once, manifest last, checked). It never touches the preview: that shows main's head.
//
// A data refresh (platform's `refresh`; refresh-build.yml built it with the feed's secrets) is stored the same way under
// _builds/<site>/<commit>/refreshes/<run>/, and never touches the preview either. A refresh runs every few hours and
// changes a few percent of its files, so it uploads only what changed (W-2156): each file whose path, size and SHA-256
// match its base (refreshBase) can be reused. Across actions commits, reuse also requires matching Content-Type and
// Cache-Control on the stored object. The manifest (version 2, with every file's MD5 for release) names the object the base holds for
// it instead. Since a refresh's manifest is a later refresh's base, every object it names, reused or new, is checked
// (size, SHA-256 and, with an MD5, the ETag) before the manifest is written, so a failed check leaves no manifest.
//
// A preview feed (platform's `preview_feed`, James 2026-12-18; PREVIEW_FEED=true): refresh-build.yml built main's head
// with the feed's secrets, and this publishes that build straight from the runner into sites/<site>/, and stores none
// of it. Release copies only from _builds/, and the live publish role reads only _builds/<site>/, so it can never be
// released. The same run's other call (LEAVE_PREVIEW=true) stores the secret-free build for release and leaves the
// preview to this one.
//
// A government site (ACCOUNT=government, the workflow's `account` input, which platform writes for a government record)
// stores its builds the same way in the Government account's Object-Locked bucket, coderizehq-gov-builds-<account>,
// instead of the preview account's. Its preview is still published to sites/<site>/ in the preview account, copied
// from there. The role is the same preview deploy role, which platform lets write and read its own _builds/<site>/ in
// that bucket.

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import {
  buildsBucket,
  checkAccount,
  checkRun,
  checkSha,
  checkSite,
  CONTENT_SHA256,
  isStoredKeyFor,
  DEFAULT_MAX_DELETE_SHARE,
  refreshRef,
  deleteGuard,
  makeManifest,
  manifestKey,
  planSync,
  pool,
  PREVIEW_BUCKET,
  PREVIEW_DISTRIBUTION,
  previewInvalidationPath,
  previewPrefix,
  readManifest,
  storedKey,
  storedPrefix,
} from './lib/build.mjs'
import { cacheControlFor, contentTypeFor, hashes, plainEtag, walkBuild } from './lib/files.mjs'
import { checkClaims, requestClaims } from './lib/oidc.mjs'
import { output, runIfMain, summary } from './lib/report.mjs'

const PARALLEL = 8

/**
 * The stored build a data refresh may reuse files from: the newest complete stored refresh of the same commit (by run
 * id, found with one delimiter list; this run's own left out), else the commit's own build. It is used only when its
 * manifest reads as that build's. Release copies the stored object's headers, so storeBuild checks Content-Type and
 * Cache-Control on each reuse candidate when the base was stored by another actions commit.
 * @returns {Promise<{ files: Map<string, { size: number, sha256: string, key: string }>, from: string, otherWorkflow: string | null } | { files: null, why: string }>}
 */
export async function refreshBase({ store, bucket, site, repo, commit, run, workflowSha }) {
  const runs = (await store.folders(bucket, `${storedPrefix(site, commit)}refreshes/`))
    .filter((r) => /^[1-9]\d{0,19}$/.test(r) && r !== String(run))
    .sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0))
  // Newest first, every listed run until one has a manifest (any number of runs may have stopped before theirs), then
  // the commit's own build. A run's manifest is written only after every object it names was checked (storeBuild).
  const candidates = [...runs.map((r) => ({ ref: refreshRef(r), what: `data refresh ${r}` })), { ref: null, what: `${commit}'s own build` }]
  for (const { ref, what } of candidates) {
    const got = await store.get(bucket, manifestKey(site, commit, ref))
    if (!got) continue
    let manifest, files
    try {
      manifest = JSON.parse(got.body.toString('utf8'))
      files = readManifest(manifest, { site, repo, commit, rebuild: ref })
    } catch (err) {
      return { files: null, why: `${what}'s manifest doesn't read (${err.message.split('\n')[0]})` }
    }
    return { files: new Map(files.map((f) => [f.path, f])), from: what, otherWorkflow: manifest.workflow_sha === workflowSha ? null : String(manifest.workflow_sha || 'unknown') }
  }
  return { files: null, why: `no complete stored build of ${commit} yet` }
}

/**
 * Checks every object a manifest names, those it reuses from another build included, against it (size and S3's own
 * SHA-256), and returns its files with each object's ETag.
 */
async function checkStored({ store, bucket, files }) {
  return pool(files, PARALLEL, async (f) => {
    const head = await store.head(bucket, f.key)
    if (!head) throw new Error(`stored build is missing ${f.path}`)
    if (head.size !== f.size) throw new Error(`stored ${f.path} is ${head.size} bytes; the manifest says ${f.size}`)
    if (head.sha256 !== f.sha256) throw new Error(`stored ${f.path} doesn't match its manifest hash`)
    if (f.md5 && plainEtag(head.etag) !== f.md5) throw new Error(`stored ${f.path} has an ETag that isn't its manifest MD5`)
    return { ...f, etag: plainEtag(head.etag) }
  })
}

/**
 * Stores the build for `commit` in `bucket` (the site's builds bucket, lib/build.mjs buildsBucket), or reuses the
 * complete one already there, then checks it against its manifest. With
 * `rebuild` ({ run, contentSha256 }), it is that content rebuild's build, stored in its own folder; with `refresh`
 * ({ run }), that data refresh's.
 * @returns {Promise<{ reused: boolean, manifestSha256: string, files: { path: string, size: number, sha256: string, key: string, etag: string }[] }>}
 */
export async function storeBuild({ store, site, repo, commit, rebuild = null, refresh = null, buildDir, workflowSha, lockfileSha256, bucket = PREVIEW_BUCKET, now = new Date(), log = console.log }) {
  if (rebuild && refresh) throw new Error('a build is a content rebuild or a data refresh, not both')
  const run = refresh ? refreshRef(refresh.run) : (rebuild?.run ?? null)
  const key = manifestKey(site, commit, run)
  let stored = await store.get(bucket, key)
  const reused = Boolean(stored)
  // Set when this run checked the objects of the manifest it wrote, before writing it.
  let checked = null

  if (stored) {
    log(`a complete build of ${commit} is already stored${refresh ? ` for data refresh ${refresh.run}` : run ? ` for content rebuild ${run}` : ''}; reusing it (this run's build is not used)`)
  } else {
    const local = await walkBuild(buildDir)
    // A data refresh reuses what its base already holds; every other build stores every file, as it always has.
    const base = refresh ? await refreshBase({ store, bucket, site, repo, commit, run: refresh.run, workflowSha }) : null
    const reuse = (f) => {
      const b = base?.files?.get(f.path)
      return b && b.size === f.size && b.sha256 === f.sha256 && isStoredKeyFor(b.key, { site, commit, file: f.path }) ? b.key : null
    }
    const entries = local.map((f) => ({ ...f, key: reuse(f) ?? storedKey(site, commit, f.path, run) }))
    let headersChanged = 0
    if (base?.otherWorkflow) {
      await pool(entries.filter((f) => f.key !== storedKey(site, commit, f.path, run)), PARALLEL, async (f) => {
        const head = await store.head(bucket, f.key)
        if (head?.contentType !== contentTypeFor(f.path) || head.cacheControl !== cacheControlFor(f.path)) {
          f.key = storedKey(site, commit, f.path, run)
          headersChanged++
        }
      })
    }
    const uploads = entries.filter((f) => f.key === storedKey(site, commit, f.path, run))
    if (base?.otherWorkflow) log(`reusing ${entries.length - uploads.length} files from ${base.from} (stored by actions ${base.otherWorkflow.slice(0, 7)}; headers checked), uploading ${headersChanged} whose headers changed`)
    else if (base?.files) log(`reusing ${entries.length - uploads.length} unchanged files from ${base.from}`)
    else if (base) log(`not reusing files: ${base.why}`)
    log(`storing ${uploads.length} files under ${storedPrefix(site, commit, run)}`)
    await pool(uploads, PARALLEL, async (f) => {
      const body = await readFile(path.join(buildDir, f.path))
      if (hashes(body).sha256 !== f.sha256) throw new Error(`${f.path} changed while deploying`)
      const result = await store.putIfAbsent(bucket, storedKey(site, commit, f.path, run), body, {
        contentType: contentTypeFor(f.path),
        cacheControl: cacheControlFor(f.path),
        sha256: f.sha256,
      })
      if (result === 'exists') {
        // Left by an earlier run that stopped before its manifest. Fine if it's the same file; a different file means
        // the build isn't reproducible, and the write-once store can't take a second version of this commit.
        const head = await store.head(bucket, storedKey(site, commit, f.path, run))
        if (head?.sha256 !== f.sha256) {
          throw new Error(`${f.path} is already stored for ${commit} with different content; this commit can't be stored again. Push a new commit to deploy`)
        }
      }
    })

    const manifest = makeManifest({ site, repo, commit, workflowSha, lockfileSha256, created: now.toISOString(), files: entries, rebuild, refresh })
    const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    // A data refresh's manifest is a later refresh's base, so every object it will name, the reused ones included, is
    // checked before it is written: a failed check leaves no manifest behind. Every other build keeps the order it
    // always had (manifest written and read back, then checked below).
    const mine = refresh ? await checkStored({ store, bucket, files: readManifest(manifest, { site, repo, commit, rebuild: run }) }) : null
    const result = await store.putIfAbsent(bucket, key, body, {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-store',
      sha256: hashes(body).sha256,
    })
    if (result === 'exists') log('another run stored the manifest first; using that one')
    stored = await store.get(bucket, key)
    if (!stored) throw new Error(`stored ${key} but can't read it back`)
    // The manifest stored is the one just checked, unless another run's won (then it is checked below like any other).
    if (mine && stored.body.equals(body)) checked = mine
  }

  const manifestSha256 = hashes(stored.body).sha256
  const files = readManifest(JSON.parse(stored.body.toString('utf8')), { site, repo, commit, rebuild: run })
  checked ??= await checkStored({ store, bucket, files })
  log(`stored build checked: ${checked.length} files match manifest ${manifestSha256}`)
  return { reused, manifestSha256, files: checked }
}

/**
 * Makes sites/<site>/ match the stored build, copied from `builds`, the bucket it is stored in.
 * @returns {Promise<{ copies: number, deletes: number, unchanged: number, invalidation: string | null }>}
 */
export async function publishPreview({ store, site, commit, files, builds = PREVIEW_BUCKET, maxShare = DEFAULT_MAX_DELETE_SHARE, log = console.log }) {
  const prefix = previewPrefix(site)
  const current = (await store.list(PREVIEW_BUCKET, prefix)).map((c) => ({ key: c.key, etag: plainEtag(c.etag) }))
  const plan = planSync(files, current)
  const guard = deleteGuard({ current: current.map((c) => c.key), deletes: plan.deletes, maxShare })
  if (guard.refusal) throw new Error(guard.refusal)
  if (plan.deletes.length) log(guard.summary)
  const keyOf = new Map(files.map((f) => [f.path, f.key ?? storedKey(site, commit, f.path)]))

  // New files first and deletes last, so the preview never links to something already gone.
  await pool(plan.copies, PARALLEL, (file) => store.copy(builds, keyOf.get(file), PREVIEW_BUCKET, `${prefix}${file}`))
  if (plan.deletes.length) await store.deleteMany(PREVIEW_BUCKET, plan.deletes.map((k) => `${prefix}${k}`))
  log(`preview: ${plan.copies.length} copied, ${plan.deletes.length} deleted, ${plan.unchanged} unchanged`)

  let invalidation = null
  if (plan.copies.length || plan.deletes.length) {
    invalidation = await store.invalidate(PREVIEW_DISTRIBUTION, [previewInvalidationPath(site)], `${site}-${commit}-${Date.now()}`)
    await store.waitInvalidation(PREVIEW_DISTRIBUTION, invalidation)
    log(`preview cache cleared (${invalidation})`)
  } else log('nothing changed; preview cache left alone')
  return { copies: plan.copies.length, deletes: plan.deletes.length, unchanged: plan.unchanged, invalidation }
}

/**
 * A preview feed's publish: makes sites/<site>/ match the build on the runner (refresh-build.yml's preview-feed-build,
 * built with the feed's secrets), uploading what changed and deleting what's gone. Stores nothing under _builds/.
 * @returns {Promise<{ copies: number, deletes: number, unchanged: number, invalidation: string | null }>}
 */
export async function publishFeedPreview({ store, site, commit, buildDir, maxShare = DEFAULT_MAX_DELETE_SHARE, log = console.log }) {
  const prefix = previewPrefix(site)
  const local = await walkBuild(buildDir)
  const current = (await store.list(PREVIEW_BUCKET, prefix)).map((c) => ({ key: c.key, etag: plainEtag(c.etag) }))
  const plan = planSync(
    local.map((f) => ({ ...f, etag: f.md5 })),
    current,
  )
  const guard = deleteGuard({ current: current.map((c) => c.key), deletes: plan.deletes, maxShare })
  if (guard.refusal) throw new Error(guard.refusal)
  if (plan.deletes.length) log(guard.summary)
  const byPath = new Map(local.map((f) => [f.path, f]))

  // New files first and deletes last, so the preview never links to something already gone.
  await pool(plan.copies, PARALLEL, async (file) => {
    const body = await readFile(path.join(buildDir, file))
    const { sha256 } = byPath.get(file)
    if (hashes(body).sha256 !== sha256) throw new Error(`${file} changed while deploying`)
    await store.put(PREVIEW_BUCKET, `${prefix}${file}`, body, { contentType: contentTypeFor(file), cacheControl: cacheControlFor(file), sha256 })
  })
  if (plan.deletes.length) await store.deleteMany(PREVIEW_BUCKET, plan.deletes.map((k) => `${prefix}${k}`))
  log(`preview (with the feed): ${plan.copies.length} uploaded, ${plan.deletes.length} deleted, ${plan.unchanged} unchanged`)

  let invalidation = null
  if (plan.copies.length || plan.deletes.length) {
    invalidation = await store.invalidate(PREVIEW_DISTRIBUTION, [previewInvalidationPath(site)], `${site}-${commit}-feed-${Date.now()}`)
    await store.waitInvalidation(PREVIEW_DISTRIBUTION, invalidation)
    log(`preview cache cleared (${invalidation})`)
  } else log('nothing changed; preview cache left alone')
  return { copies: plan.copies.length, deletes: plan.deletes.length, unchanged: plan.unchanged, invalidation }
}

async function main() {
  const env = process.env
  const site = checkSite(env.SITE)
  const commit = checkSha(env.COMMIT)
  // The run's own commit, which the OIDC token names: the commit built, except in a content rebuild or a data refresh.
  const runSha = checkSha(env.RUN_SHA || env.COMMIT, 'run')
  const rebuild = env.REBUILD_RUN ? { run: checkRun(env.REBUILD_RUN), contentSha256: CONTENT_SHA256.test(env.CONTENT_SHA256 ?? '') ? env.CONTENT_SHA256 : null } : null
  const refresh = env.REFRESH_RUN ? { run: checkRun(env.REFRESH_RUN) } : null
  const feed = env.PREVIEW_FEED === 'true'
  if (feed && (rebuild || refresh)) throw new Error('a preview feed publish is neither a content rebuild nor a data refresh')
  if (feed && env.LEAVE_PREVIEW === 'true') throw new Error("a preview feed publish can't leave the preview alone")
  if (!rebuild && !refresh && commit !== runSha) throw new Error(`deploy-preview builds the run's own commit ${runSha}, not ${commit}, except in a content rebuild or a data refresh`)
  const workflowSha = checkSha(env.WORKFLOW_SHA, 'workflow')
  // Before any AWS call: live or government, nothing else.
  const builds = buildsBucket(checkAccount(env.ACCOUNT))
  const repo = env.REPO
  const maxShare = env.MAX_DELETE_SHARE ? Number(env.MAX_DELETE_SHARE) : DEFAULT_MAX_DELETE_SHARE
  if (!/^[0-9a-f]{64}$/.test(env.LOCKFILE_SHA256 ?? '')) throw new Error('LOCKFILE_SHA256 is not a SHA-256')

  const problems = checkClaims(await requestClaims(), { workflow: 'deploy-preview.yml', workflowSha, repo, commit: runSha })
  if (problems.length) throw new Error(`the OIDC token doesn't match this run: ${problems.join('; ')}`)

  const { awsStore } = await import('./lib/aws.mjs')
  const store = awsStore()
  if (feed) {
    if (env.PUBLISH !== 'true') {
      console.log(`::notice::${commit} is no longer main's head; left the preview to the newer run`)
      summary('Preview not updated: a newer commit is on main and its own run publishes it.')
      return
    }
    const result = await publishFeedPreview({ store, site, commit, buildDir: env.BUILD_DIR, maxShare })
    const cache = result.invalidation ? `cache cleared (${result.invalidation})` : 'cache left alone'
    summary(
      `### Preview (with the feed's data)\n\nhttps://${site}.preview.coderize.dev: ${result.copies} uploaded, ${result.deletes} deleted, ` +
        `${result.unchanged} unchanged, ${cache}. Not stored: no release can publish this build.`,
    )
    return
  }
  const stored = await storeBuild({
    store,
    site,
    repo,
    commit,
    rebuild,
    refresh,
    buildDir: env.BUILD_DIR,
    workflowSha,
    lockfileSha256: env.LOCKFILE_SHA256,
    bucket: builds,
  })
  output('manifest-sha256', stored.manifestSha256)
  const how = stored.reused ? 'Reused' : 'Stored'
  summary(
    `### Stored build\n\n${how} \`${storedPrefix(site, commit, refresh ? refreshRef(refresh.run) : (rebuild?.run ?? null))}\`: ${stored.files.length} files, ` +
      `manifest SHA-256 \`${stored.manifestSha256}\`.`,
  )

  if (refresh) {
    console.log(`::notice::data refresh of ${commit} stored for release; the preview shows main's head, built with no secrets, and is left alone`)
    summary("Preview not updated: this is a data refresh, and the preview shows main's head, built with no secrets.")
    return
  }
  if (rebuild) {
    console.log(`::notice::content rebuild of ${commit} stored for release; the preview shows main's head and is left alone`)
    summary("Preview not updated: this is a content rebuild of the live commit, and the preview shows main's head.")
    return
  }

  if (env.LEAVE_PREVIEW === 'true') {
    console.log(`::notice::${commit} stored for release; the preview is published by this run's preview feed`)
    summary("Preview not updated here: this site's preview shows its feed's data, published by the same run's preview feed.")
    return
  }
  if (env.PUBLISH !== 'true') {
    console.log(`::notice::${commit} is no longer main's head; stored its build but left the preview to the newer run`)
    summary('Preview not updated: a newer commit is on main and its own run publishes it.')
    return
  }
  const result = await publishPreview({ store, site, commit, files: stored.files, builds, maxShare })
  const cache = result.invalidation ? `cache cleared (${result.invalidation})` : 'cache left alone'
  summary(
    `### Preview\n\nhttps://${site}.preview.coderize.dev: ${result.copies} copied, ${result.deletes} deleted, ` +
      `${result.unchanged} unchanged, ${cache}.`,
  )
}

runIfMain(import.meta.url, main)
