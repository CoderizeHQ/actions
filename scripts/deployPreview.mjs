// deploy-preview's publish step (plan, Phase 3 "Shared workflows"; platform's site contract). Runs as the site's
// coderizehq-preview-deploy-<site> role, after the build job has built the commit without any credentials:
// 1. stores the build write-once under _builds/<site>/<commit>/ (every write is If-None-Match: *), or reuses the
//    complete build already stored for that commit, which is what release will publish;
// 2. checks every file it stored (size, S3's own SHA-256, and an ETag that is the MD5);
// 3. writes manifest.json last (lib/build.mjs, "The manifest"), so a manifest means a complete, checked build;
// 4. when the commit is still main's head, copies the stored build into sites/<site>/ server-side, deletes what the
//    build no longer has (refusing a mass delete), and clears the preview cache only if something changed.
//
// A content rebuild (lib/rebuild.mjs; the site's platform-written rebuild workflow, with `rebuild-commit`) builds the
// commit live runs now, not the run's own, and stores it under _builds/<site>/<commit>/rebuilds/<run>/ instead, the
// same way (write-once, manifest last, checked). It never touches the preview: that shows main's head.
//
// A data refresh (platform's `refresh`; refresh-build.yml built it with the feed's secrets) is stored the same way under
// _builds/<site>/<commit>/refreshes/<run>/, and never touches the preview either. It stores only the files that differ
// from the commit's newest stored refresh (or, before its first, the commit's own build): its manifest still lists
// every file of the build, and points each unchanged one at the earlier build's key (C3186: lapeerrealty.com's
// 3-hourly refresh rewrote about 15,800 files to change about 600).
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
  refreshesPrefix,
  storedKey,
  storedPrefix,
} from './lib/build.mjs'
import { cacheControlFor, contentTypeFor, hashes, plainEtag, walkBuild } from './lib/files.mjs'
import { checkClaims, requestClaims } from './lib/oidc.mjs'
import { output, runIfMain, summary } from './lib/report.mjs'

const PARALLEL = 8

// How many of a commit's newest other refreshes findBase tries before falling back to the commit's own build: one is
// enough unless the newest runs stopped before their manifests.
const BASE_TRIES = 3

/**
 * The stored build a data refresh reuses unchanged files from: the newest other refresh of the same commit that has a
 * manifest, else the commit's own build, else none (the refresh stores every file). Any of them is correct: a file is
 * reused only when its bytes and headers are the same (reusableKeys), so the choice only decides how much is stored.
 * @returns {Promise<{ key: string, sha256: string, files: Map<string, ReturnType<typeof readManifest>[number]> } | null>}
 */
export async function findBase({ store, bucket, site, repo, commit, run, log = console.log }) {
  const order = (a, b) => (BigInt(a) < BigInt(b) ? 1 : BigInt(a) > BigInt(b) ? -1 : 0)
  const runs = (await store.folders(bucket, refreshesPrefix(site, commit))).filter((r) => /^[1-9]\d{0,19}$/.test(r) && r !== run).sort(order)
  for (const ref of [...runs.slice(0, BASE_TRIES).map(refreshRef), null]) {
    const key = manifestKey(site, commit, ref)
    const got = await store.get(bucket, key)
    if (!got) continue
    try {
      const files = readManifest(JSON.parse(got.body.toString('utf8')), { site, repo, commit, rebuild: ref })
      return { key, sha256: hashes(got.body).sha256, files: new Map(files.map((f) => [f.path, f])) }
    } catch (err) {
      log(`not reusing files from ${key}: ${err.message}`)
    }
  }
  return null
}

/**
 * Which of the local files `base` already stores exactly as this run would: the same size, SHA-256 and MD5, and the
 * Content-Type and Cache-Control this run would store it with (the rules change between versions: 1.15.2 changed which
 * files are cached for a year). A version 2 base records all of that; a version 1 base (a commit's own build stored
 * before version 2) has no headers in its manifest, so each candidate is asked of S3 once, which also checks its bytes.
 * @returns {Promise<Map<string, string>>} path -> the key its bytes stay at
 */
export async function reusableKeys({ store, bucket, base, local }) {
  const keys = new Map()
  const candidates = local.filter((f) => base.files.get(f.path)?.sha256 === f.sha256 && base.files.get(f.path)?.size === f.size)
  await pool(candidates, PARALLEL, async (f) => {
    const b = base.files.get(f.path)
    const contentType = contentTypeFor(f.path)
    const cacheControl = cacheControlFor(f.path)
    if (b.md5) {
      if (b.md5 === f.md5 && b.contentType === contentType && b.cacheControl === cacheControl) keys.set(f.path, b.key)
      return
    }
    const head = await store.head(bucket, b.key)
    const same = head && head.size === f.size && head.sha256 === f.sha256 && plainEtag(head.etag) === f.md5
    if (same && head.contentType === contentType && head.cacheControl === cacheControl) keys.set(f.path, b.key)
  })
  return keys
}

/**
 * Checks stored files against what the manifest says of them, by HEAD: there, the size, S3's own SHA-256, and (for a
 * version 2 entry) an ETag that is the MD5, which release and the publish checks compare live against.
 * @returns {Promise<{ path: string, size: number, sha256: string, key: string, etag: string }[]>}
 */
async function checkStored(store, bucket, files) {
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
 * complete one already there, and checks it. With `rebuild` ({ run, contentSha256 }), it is that content rebuild's
 * build, stored in its own folder; with `refresh` ({ run }), that data refresh's, which stores only the files that
 * differ from its base (findBase) and points its manifest at the base's keys for the rest.
 *
 * What this run stores is checked in S3 before the manifest is written, so a manifest only ever names checked bytes:
 * the files a later refresh reuses from it are taken on its word, and checked again by release when it reads them.
 * @returns {Promise<{ reused: boolean, manifestSha256: string, files: { path: string, size: number, sha256: string,
 *   key: string, etag: string }[], stored?: number }>} `stored`: how many files this run wrote
 */
export async function storeBuild({ store, site, repo, commit, rebuild = null, refresh = null, buildDir, workflowSha, lockfileSha256, bucket = PREVIEW_BUCKET, now = new Date(), log = console.log }) {
  if (rebuild && refresh) throw new Error('a build is a content rebuild or a data refresh, not both')
  const run = refresh ? refreshRef(refresh.run) : (rebuild?.run ?? null)
  const key = manifestKey(site, commit, run)
  const own = storedPrefix(site, commit, run)
  const ownFiles = `${own}files/`
  let stored = await store.get(bucket, key)
  const reused = Boolean(stored)
  let checked = null
  let written

  if (stored) {
    log(`a complete build of ${commit} is already stored${refresh ? ` for data refresh ${refresh.run}` : run ? ` for content rebuild ${run}` : ''}; reusing it (this run's build is not used)`)
  } else {
    const local = (await walkBuild(buildDir)).map((f) => ({ ...f, contentType: contentTypeFor(f.path), cacheControl: cacheControlFor(f.path), key: storedKey(site, commit, f.path, run) }))
    const base = refresh ? await findBase({ store, bucket, site, repo, commit, run: refresh.run, log }) : null
    const kept = base ? await reusableKeys({ store, bucket, base, local }) : new Map()
    const files = local.map((f) => (kept.has(f.path) ? { ...f, key: kept.get(f.path) } : f))
    const fresh = files.filter((f) => !kept.has(f.path))
    written = fresh.length
    log(`storing ${fresh.length} of ${local.length} files under ${own}${base ? `; ${kept.size} unchanged since ${base.key} stay where they are` : ''}`)
    await pool(fresh, PARALLEL, async (f) => {
      const body = await readFile(path.join(buildDir, f.path))
      if (hashes(body).sha256 !== f.sha256) throw new Error(`${f.path} changed while deploying`)
      const result = await store.putIfAbsent(bucket, f.key, body, { contentType: f.contentType, cacheControl: f.cacheControl, sha256: f.sha256 })
      if (result === 'exists') {
        // Left by an earlier run that stopped before its manifest. Fine if it's the same file; a different file means
        // the build isn't reproducible, and the write-once store can't take a second version of this commit.
        const head = await store.head(bucket, f.key)
        if (head?.sha256 !== f.sha256) {
          throw new Error(`${f.path} is already stored for ${commit} with different content; this commit can't be stored again. Push a new commit to deploy`)
        }
      }
    })
    const freshChecked = await checkStored(store, bucket, fresh)

    const manifest = makeManifest({
      site,
      repo,
      commit,
      workflowSha,
      lockfileSha256,
      created: now.toISOString(),
      files,
      rebuild,
      refresh,
      base: kept.size ? { key: base.key, sha256: base.sha256 } : null,
    })
    const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    const result = await store.putIfAbsent(bucket, key, body, {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-store',
      sha256: hashes(body).sha256,
    })
    stored = await store.get(bucket, key)
    if (!stored) throw new Error(`stored ${key} but can't read it back`)
    if (result === 'exists') log('another run stored the manifest first; using that one')
    else {
      const etags = new Map(freshChecked.map((f) => [f.path, f.etag]))
      checked = files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, key: f.key, etag: etags.get(f.path) ?? f.md5 }))
    }
  }

  const manifestSha256 = hashes(stored.body).sha256
  if (!checked) {
    // A build stored earlier (or by another run): what is in its own folder is checked again. A version 2 manifest's
    // references to earlier builds were checked when those builds were stored, and nothing there can change since.
    const files = readManifest(JSON.parse(stored.body.toString('utf8')), { site, repo, commit, rebuild: run })
    const mine = files.filter((f) => !f.md5 || f.key.startsWith(ownFiles))
    const heads = new Map((await checkStored(store, bucket, mine)).map((f) => [f.path, f.etag]))
    checked = files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, key: f.key, etag: heads.get(f.path) ?? f.md5 }))
  }
  const shared = checked.filter((f) => !f.key.startsWith(ownFiles)).length
  log(`stored build checked: ${checked.length} files match manifest ${manifestSha256}${shared ? ` (${shared} kept from earlier builds of ${commit})` : ''}`)
  return { reused, manifestSha256, files: checked, ...(written === undefined ? {} : { stored: written }) }
}

/**
 * Makes sites/<site>/ match the stored build, copied from `builds`, the bucket it is stored in, each file from its key
 * (storeBuild's files).
 * @returns {Promise<{ copies: number, deletes: number, unchanged: number, invalidation: string | null }>}
 */
export async function publishPreview({ store, site, commit, files, builds = PREVIEW_BUCKET, maxShare = DEFAULT_MAX_DELETE_SHARE, log = console.log }) {
  const prefix = previewPrefix(site)
  const current = (await store.list(PREVIEW_BUCKET, prefix)).map((c) => ({ key: c.key, etag: plainEtag(c.etag) }))
  const plan = planSync(files, current)
  const guard = deleteGuard({ current: current.map((c) => c.key), deletes: plan.deletes, maxShare })
  if (guard.refusal) throw new Error(guard.refusal)
  if (plan.deletes.length) log(guard.summary)
  const keys = new Map(files.map((f) => [f.path, f.key ?? storedKey(site, commit, f.path)]))

  // New files first and deletes last, so the preview never links to something already gone.
  await pool(plan.copies, PARALLEL, (file) => store.copy(builds, keys.get(file), PREVIEW_BUCKET, `${prefix}${file}`))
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

async function main() {
  const env = process.env
  const site = checkSite(env.SITE)
  const commit = checkSha(env.COMMIT)
  // The run's own commit, which the OIDC token names: the commit built, except in a content rebuild or a data refresh.
  const runSha = checkSha(env.RUN_SHA || env.COMMIT, 'run')
  const rebuild = env.REBUILD_RUN ? { run: checkRun(env.REBUILD_RUN), contentSha256: CONTENT_SHA256.test(env.CONTENT_SHA256 ?? '') ? env.CONTENT_SHA256 : null } : null
  const refresh = env.REFRESH_RUN ? { run: checkRun(env.REFRESH_RUN) } : null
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
  const kept = stored.stored !== undefined && stored.stored < stored.files.length ? ` (${stored.stored} written by this run, the rest unchanged and kept where earlier builds stored them)` : ''
  summary(
    `### Stored build\n\n${how} \`${storedPrefix(site, commit, refresh ? refreshRef(refresh.run) : (rebuild?.run ?? null))}\`: ${stored.files.length} files${kept}, ` +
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
