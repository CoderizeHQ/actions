// The stored build and its manifest (platform's site contract), and the plan for syncing a folder to match a build.
// Pure functions only; deployPreview.mjs and release.mjs do the S3 calls.

import { isContentHashed } from './files.mjs'

export const PREVIEW_ACCOUNT = '798070830797'
export const LIVE_ACCOUNT = '243891826043'
// The Government account (platform aws/government): government sites' stored builds and live hosting, every bucket
// Object-Locked (governance, 7 years).
export const GOVERNMENT_ACCOUNT = '355600359887'
export const PREVIEW_BUCKET = `coderizehq-previews-${PREVIEW_ACCOUNT}`
export const GOVERNMENT_BUILDS_BUCKET = `coderizehq-gov-builds-${GOVERNMENT_ACCOUNT}`
// The government redirect store (platform aws/government/hosting.tf): key "<apex><path>", filled from each live
// government record's `redirects` by platform's redirect sync, read by the government router.
export const GOVERNMENT_REDIRECT_STORE = 'coderizehq-government-redirects'
// The one preview distribution answering *.preview.coderize.dev (contract, "Accounts and existing pieces").
export const PREVIEW_DISTRIBUTION = 'ENVVLCNVOIDL8'

// The account a site is published in, as deploy-preview's and release's `account` input names it (platform writes
// `account: government` for a government record; every other site passes nothing and gets `live`). Each maps to the
// account its live bucket and publish role are in, and to the bucket its builds are stored in. Previews are always in
// the preview account.
export const ACCOUNTS = Object.freeze({
  live: Object.freeze({ id: LIVE_ACCOUNT, builds: PREVIEW_BUCKET, neverDelete: false }),
  government: Object.freeze({ id: GOVERNMENT_ACCOUNT, builds: GOVERNMENT_BUILDS_BUCKET, neverDelete: true }),
})

/** `account` is live or government; a missing one is live. Anything else (an empty string included) is refused. */
export function checkAccount(account) {
  const name = account ?? 'live'
  if (!Object.hasOwn(ACCOUNTS, name)) throw new Error(`account must be live or government (got ${JSON.stringify(account)})`)
  return name
}

/** Where a site's builds are stored: the preview account's bucket, or a government site's locked bucket. */
export const buildsBucket = (account = 'live') => ACCOUNTS[checkAccount(account)].builds

// At most 38 characters: coderizehq-preview-deploy-<site> must fit IAM's 64-character role names.
const SITE = /^[a-z0-9-]{1,38}$/
const SHA = /^[0-9a-f]{40}$/

/** `site` is the domain with dots as hyphens; it names folders, roles and the live bucket. */
export function checkSite(site) {
  if (!SITE.test(site ?? '')) throw new Error(`not a site name: ${JSON.stringify(site)}`)
  return site
}

export function checkSha(sha, what = 'commit') {
  if (!SHA.test(sha ?? '')) throw new Error(`not a 40-character ${what} SHA: ${JSON.stringify(sha)}`)
  return sha
}

export const previewRoleArn = (site) => `arn:aws:iam::${PREVIEW_ACCOUNT}:role/coderizehq-preview-deploy-${checkSite(site)}`
export const liveRoleArn = (site, account = 'live') =>
  `arn:aws:iam::${ACCOUNTS[checkAccount(account)].id}:role/coderizehq-live-publish-${checkSite(site)}`
export const liveBucket = (site) => `coderizehq-live-${checkSite(site)}`

// The stored build: _builds/<site>/<commit>/manifest.json, with the files under files/. The contract puts files and
// manifest side by side; a build with its own root manifest.json (a web app manifest) would then collide with the
// build manifest, so files sit one folder down. IAM is unaffected: every grant is on _builds/<site>/*.
export const buildPrefix = (site, commit) => `_builds/${checkSite(site)}/${checkSha(commit)}/`

// A content rebuild (platform's `rebuild` record field, its README "Content rebuilds"): the commit live already runs,
// built again because what its build fetches has changed. The first build of a commit can't be stored twice, so each
// rebuild is stored, write-once like any build, in a folder of its own under that commit's, named for the workflow run
// that built it (the site's rebuild workflow, whose deploy-preview and release jobs share the run id):
// _builds/<site>/<commit>/rebuilds/<run>/, its files under files/ and manifest.json beside them. IAM is unaffected:
// every grant is on _builds/<site>/*.
const RUN = /^[1-9]\d{0,19}$/

/** A workflow run id, as the rebuild folder's name. */
export function checkRun(run) {
  if (!RUN.test(String(run ?? ''))) throw new Error(`not a workflow run id: ${JSON.stringify(run)}`)
  return String(run)
}

export const rebuildPrefix = (site, commit, run) => `${buildPrefix(site, commit)}rebuilds/${checkRun(run)}/`

// A data refresh (platform's `refresh` record field, its README "Data refreshes"): the commit live runs now, or the
// commit a release has just approved, built again with a feed's secrets (refresh-build.yml) so its feed data is fresh.
// It is stored the same way, beside the commit's first build, in a folder named for the run that built it:
// _builds/<site>/<commit>/refreshes/<run>/. IAM is unaffected: every grant is on _builds/<site>/*.
export const refreshPrefix = (site, commit, run) => `${buildPrefix(site, commit)}refreshes/${checkRun(run)}/`
/** The folder holding every data refresh of a commit, one subfolder per run. */
export const refreshesPrefix = (site, commit) => `${buildPrefix(site, commit)}refreshes/`

/**
 * Which stored build of a commit, as the key helpers below take it: null (the commit's own), a run id (a content
 * rebuild's), or a data refresh's, made by refreshRef(run).
 */
export const refreshRef = (run) => ({ refresh: checkRun(run) })
export const isRefreshRef = (ref) => typeof ref === 'object' && ref !== null
const prefixOf = (site, commit, ref) =>
  !ref ? buildPrefix(site, commit) : isRefreshRef(ref) ? refreshPrefix(site, commit, ref.refresh) : rebuildPrefix(site, commit, ref)

/** The stored build's folder: the commit's own, or, with `rebuild` (a run id), that content rebuild's, or a refresh's. */
export const storedPrefix = (site, commit, rebuild = null) => prefixOf(site, commit, rebuild)
export const manifestKey = (site, commit, rebuild = null) => `${prefixOf(site, commit, rebuild)}manifest.json`
export const storedKey = (site, commit, file, rebuild = null) => `${prefixOf(site, commit, rebuild)}files/${file}`
export const previewPrefix = (site) => `sites/${checkSite(site)}/`
// The router rewrites <site>.preview.coderize.dev/<path> to /sites/<site>/<path> before the cache, so this clears one
// site's cached pages and nobody else's.
export const previewInvalidationPath = (site) => `/${previewPrefix(site)}*`

/** A content hash, as platform's content check sends it: SHA-256 in hex. */
export const CONTENT_SHA256 = /^[0-9a-f]{64}$/

// The manifest. Version 1 (every build stored up to 1.15.2) lists each file's size and SHA-256, and the file is at
// storedKey(site, commit, path, <the build's own ref>). Version 2 (every build stored since) lists, for each file of
// the full build, also its MD5 (the ETag S3 gives it, so release can tell what live already has without downloading
// it), the Content-Type and Cache-Control it is stored with, and `key`: where its bytes are. That is the build's own
// files/<path>, or, for a data refresh, the same path in an earlier stored build of the same commit whose bytes and
// headers are identical (deployPreview.mjs storeBuild), so a refresh stores only what changed. Such a reference stays
// valid for good: stored builds are write-once and undeletable (platform aws/preview/hosting.tf: every write to
// _builds/* must be If-None-Match: *, s3:DeleteObject and s3:DeleteObjectVersion are denied to everyone, and the
// lifecycle expires only noncurrent versions, which write-once never makes, and a retired site's whole folder; the
// Government account's builds bucket is also Object-Locked). `base` names the manifest the references came from.
export const MANIFEST_VERSION = 2

/**
 * @param {{ site: string, repo: string, commit: string, workflowSha: string, lockfileSha256: string,
 *   created: string, files: { path: string, size: number, sha256: string, md5: string, contentType: string,
 *   cacheControl: string, key: string }[], rebuild?: { run: string, contentSha256: string | null } | null,
 *   refresh?: { run: string } | null, base?: { key: string, sha256: string } | null }} b `rebuild`: a content
 *   rebuild's run and the content hash platform sent; `refresh`: a data refresh's run (the manifest says which it is; a
 *   commit's first build has neither field); `base`: the stored build a refresh reuses files from
 */
export function makeManifest(b) {
  const files = {}
  for (const f of b.files) {
    files[f.path] = { size: f.size, sha256: f.sha256, md5: f.md5, content_type: f.contentType, cache_control: f.cacheControl, key: f.key }
  }
  return {
    version: MANIFEST_VERSION,
    site: checkSite(b.site),
    repo: b.repo,
    commit: checkSha(b.commit),
    workflow_sha: checkSha(b.workflowSha, 'workflow'),
    lockfile_sha256: b.lockfileSha256,
    created: b.created,
    ...(b.rebuild ? { rebuild: { run: checkRun(b.rebuild.run), content_sha256: b.rebuild.contentSha256 ?? null } } : {}),
    ...(b.refresh ? { refresh: { run: checkRun(b.refresh.run) } } : {}),
    ...(b.base ? { base: { key: b.base.key, sha256: b.base.sha256 } } : {}),
    files,
  }
}

/**
 * Whether `key` is where a stored build of this site and commit keeps `file`: its own files/, a content rebuild's or a
 * data refresh's. A version 2 manifest may point only there, never at another site or commit.
 */
export function isStoredKeyOf(site, commit, file, key) {
  const prefix = buildPrefix(site, commit)
  if (typeof key !== 'string' || !key.startsWith(prefix) || !key.endsWith(`/files/${file}`)) return false
  const folder = key.slice(prefix.length, key.length - `files/${file}`.length)
  return folder === '' || /^(rebuilds|refreshes)\/[1-9]\d{0,19}\/$/.test(folder)
}

/**
 * Checks a stored manifest belongs to this site, repo and commit (and, with `rebuild`, to that content rebuild's run,
 * or to a refreshRef's data refresh) and is well-formed. A version 1 manifest (stored before version 2) reads as it
 * always did, each file at the build's own key; a version 2 one also gives each file's MD5, headers and key.
 * @returns {{ path: string, size: number, sha256: string, key: string, md5?: string, contentType?: string,
 *   cacheControl?: string }[]} its files, sorted; `md5` only from a version 2 manifest
 */
export function readManifest(manifest, { site, repo, commit, rebuild = null }) {
  const problems = []
  const version = manifest?.version
  if (version !== 1 && version !== MANIFEST_VERSION) problems.push(`manifest version ${version} is not 1 or ${MANIFEST_VERSION}`)
  if (manifest?.site !== site) problems.push(`manifest is for site ${manifest?.site}, not ${site}`)
  if (manifest?.repo !== repo) problems.push(`manifest is for repo ${manifest?.repo}, not ${repo}`)
  if (manifest?.commit !== commit) problems.push(`manifest is for commit ${manifest?.commit}, not ${commit}`)
  const rebuildRun = rebuild && !isRefreshRef(rebuild) ? String(rebuild) : null
  const refreshRun = isRefreshRef(rebuild) ? String(rebuild.refresh) : null
  if ((manifest?.rebuild?.run ?? null) !== rebuildRun) {
    problems.push(rebuildRun ? `manifest isn't content rebuild ${rebuildRun}'s` : 'manifest is a content rebuild, not the commit\'s own build')
  }
  if ((manifest?.refresh?.run ?? null) !== refreshRun) {
    problems.push(refreshRun ? `manifest isn't data refresh ${refreshRun}'s` : 'manifest is a data refresh, not the commit\'s own build')
  }
  const entries = Object.entries(manifest?.files ?? {})
  if (entries.length === 0) problems.push('manifest lists no files')
  for (const [file, f] of entries) {
    if (!Number.isInteger(f?.size) || !/^[0-9a-f]{64}$/.test(f?.sha256 ?? '')) problems.push(`bad entry for ${file}`)
    else if (version === MANIFEST_VERSION) {
      if (!/^[0-9a-f]{32}$/.test(f.md5 ?? '') || typeof f.content_type !== 'string' || typeof f.cache_control !== 'string') problems.push(`bad entry for ${file}`)
      // Only where this site's commit is stored: release reads and copies from the key, so a manifest can't send it
      // anywhere else (IAM would refuse another site's anyway).
      else if (!isStoredKeyOf(site, commit, file, f.key)) problems.push(`${file}'s key isn't a stored build of ${site} at ${commit}`)
    }
  }
  if (problems.length) throw new Error(problems.join('; '))
  const own = (file) => storedKey(site, commit, file, rebuild)
  return entries
    .map(([file, f]) =>
      version === MANIFEST_VERSION
        ? { path: file, size: f.size, sha256: f.sha256, md5: f.md5, contentType: f.content_type, cacheControl: f.cache_control, key: f.key }
        : { path: file, size: f.size, sha256: f.sha256, key: own(file) },
    )
    .sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** Whether every file of a read manifest (readManifest) carries its MD5: a version 2 build. */
export const hasHashes = (files) => files.length > 0 && files.every((f) => typeof f.md5 === 'string')

/**
 * What to copy and delete so `current` (keys relative to the folder, with their ETags) matches the build.
 * @param {{ path: string, etag: string }[]} build each build file with its stored ETag (its MD5)
 * @param {{ key: string, etag: string }[]} current
 */
export function planSync(build, current) {
  const have = new Map(current.map((c) => [c.key, c.etag]))
  const want = new Set(build.map((b) => b.path))
  return {
    copies: build.filter((b) => have.get(b.path) !== b.etag).map((b) => b.path),
    deletes: current.filter((c) => !want.has(c.key)).map((c) => c.key),
    unchanged: build.filter((b) => have.get(b.path) === b.etag).length,
  }
}

// The mass-delete guard: a deploy that would delete more than this share of what's there is refused. A broken build
// that outputs one page must not empty a site. Small deletions (DELETE_FLOOR or fewer files in all, hashed or not)
// always pass, so a small site can still lose a page. Content-hashed files (isContentHashed, the same rule that caches
// them for a year: assets/index-BX12ab3d.js, _astro/Foo.B3x9kq_Z.js, _astro/icon.6reJa1b9_nw6iD.webp) are left out of
// the share: a bundler update that re-chunks, or a change to image settings, drops a dozen of them and writes new ones
// under new names, and nothing a visitor loads by a fixed URL is lost. Above the floor,
// the share is unhashed files deleted / unhashed files there now, however few those are, so a broken build that keeps
// only index.html of a small app's 9 unhashed files is refused for its 8, though 8 alone is under the floor. A publish
// above the floor on a site with no unhashed files at all is refused too: there is nothing to check it against.
export const DEFAULT_MAX_DELETE_SHARE = 0.25
export const DELETE_FLOOR = 10

/**
 * @param {{ current: string[], deletes: string[], maxShare?: number }} plan the keys there now and the keys to delete
 * @returns {{ refusal: string | null, summary: string }} the reason to refuse (or null), and a line for the log
 */
export function deleteGuard({ current, deletes, maxShare = DEFAULT_MAX_DELETE_SHARE }) {
  const hashed = deletes.filter(isContentHashed).length
  const gone = deletes.length - hashed
  const there = current.filter((key) => !isContentHashed(key)).length
  const summary = `delete guard: ${hashed} content-hashed files replaced (not counted), ${gone} of ${there} unhashed files deleted`
  if (!(maxShare >= 0 && maxShare <= 1)) return { refusal: `max-delete-share must be between 0 and 1 (got ${maxShare})`, summary }
  if (deletes.length <= DELETE_FLOOR || maxShare === 1) return { refusal: null, summary }
  const besides = hashed ? `, besides ${hashed} content-hashed files replaced` : ''
  let what = null
  if (there === 0) what = 'the site has no unhashed files (no pages) to check the deletions against'
  else if (gone > there * maxShare) {
    const none = gone === there ? ", leaving none of the site's pages" : ''
    what = `would delete ${gone} of ${there} unhashed files (more than ${Math.round(maxShare * 100)}%)${none}`
  }
  if (!what) return { refusal: null, summary }
  return { refusal: `${what}${besides}; refusing. If that's intended, raise max-delete-share in the site's workflow for one run`, summary }
}

// Never delete (a government site, platform's `"government": true` records in the Government account): its releases
// delete nothing from live. An object the new build no longer has stays where it is, so its URL keeps answering, except
// a page (an .html object), which must not be left serving content the site has dropped: the release is refused unless
// the record has a redirect for the page's URL, which the router then answers with a 301 before the old object is ever
// reached (the redirect map is read before any file, platform's router.js).

/** A page is an HTML object (.html or .htm); everything else (assets, documents, images) is a file. */
export const isPage = (key) => /\.html?$/i.test(key)

/**
 * The URL a page is served at, as the router maps paths to objects: index.html is /, <dir>/index.html is /<dir> (the
 * router strips a trailing slash and serves /<dir>/index.html), and any other object is /<key>.
 */
export function pageUrl(key) {
  if (key === 'index.html') return '/'
  if (key.endsWith('/index.html')) return `/${key.slice(0, -'/index.html'.length)}`
  return `/${key}`
}

/**
 * The forms a page's URL can take as a redirect key. The router keys the map by the request's path as the browser sent
 * it (percent-encoded, never decoded), and a record's path can hold no space, `?` or `#`, so /Board Minutes.html is
 * /Board%20Minutes.html there and old#page.html is /old%23page.html. The forms, each segment encoded and `/` kept:
 * - the raw path, for a key with nothing to encode;
 * - each segment through encodeURIComponent (`#`, `?`, spaces, unicode, and also `,` `;` `=` `&` `+` `$` `@` `:`);
 * - the way a browser sends it: encodeURI's encoding (spaces and unicode, reserved characters left alone), with `#`
 *   and `?` encoded too, since sent raw they would end the path.
 * @returns {string[]} the distinct forms
 */
export function redirectKeys(url) {
  const component = url.split('/').map((s) => encodeURIComponent(s)).join('/')
  return [...new Set([url, component, redirectKey(url)])]
}

/** A page URL as a browser requests it, so as a record's redirect key should name it (redirectKeys). */
export const redirectKey = (url) =>
  url
    .split('/')
    .map((s) => encodeURI(s).replaceAll('#', '%23').replaceAll('?', '%3F'))
    .join('/')

/**
 * Whether `redirects` (the site's redirect map: path -> target) covers a dropped page: an entry for the page's URL in
 * any of the forms the router can see it in (redirectKeys).
 * @param {Map<string, string>} redirects
 */
export function redirectCovers(redirects, key) {
  return redirectKeys(pageUrl(key)).some((k) => redirects.has(k))
}

/**
 * What a never-delete release does with what the build no longer has.
 * @param {string[]} dropped keys live has that the build doesn't
 * @param {Map<string, string> | null} redirects the site's redirect map (needed only when a page is dropped)
 * @returns {{ kept: string[], redirected: string[], refused: string[] }} every dropped key is kept; `refused` lists the
 *   pages with no redirect (the release must stop), `redirected` the pages a redirect covers
 */
export function neverDeletePlan(dropped, redirects) {
  const pages = dropped.filter(isPage)
  const covered = (k) => Boolean(redirects) && redirectCovers(redirects, k)
  return {
    kept: [...dropped],
    redirected: pages.filter(covered),
    refused: pages.filter((k) => !covered(k)),
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; rejects on the first failure. */
export async function pool(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}
