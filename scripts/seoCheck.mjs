// ci-site's post-build SEO check (plan, Phase 3 "Shared workflows", ci-site), on the built files, never the source,
// so it checks what will be served whatever produced it. It has three modes: indexed (the default), noindex and
// delisted (both below). Indexed mode:
// - robots.txt exists, doesn't block every crawler, and names a sitemap that is in the build;
// - the site's host is the one robots.txt's sitemap is on (a PR can't see the site record: platform is private);
// - every URL in the sitemap is https on that host, has no trailing slash (the home page stays /), and has a built
//   page that isn't noindex;
// - every indexable page has exactly one canonical, absolute and https on that host, with no trailing slash, and not
//   the home page's unless it is the home page (error pages and noindex pages may have none, never two);
// - every page has a non-empty <title>, and no two pages share one;
// - no internal link has a trailing slash (`/about/`, `/about/#team`).
// Redirect pages (a meta refresh) are skipped. Pages are served the way live serves them: /page from page/index.html.
//
// Noindex mode (INDEXED=false), for a site whose platform record says `"indexed": false`: a sign-in app kept out of
// search on purpose. robots.txt must disallow every crawler from the whole site and name no sitemap, the build has no
// sitemap*.xml, and pages need no canonical (one that is there is still checked). Titles and links are checked as
// usual. Only platform asks for it: its app-checks.yml passes ci-site's `indexed` input from the record, through the
// app repo's SITE_PACKAGES variable, which a PR can't change.
//
// Delisted mode (SEARCH=delisted), for a public site leaving search (an indexed demo being taken out, W-2113): crawlers
// must still reach every page to see its noindex and drop it. robots.txt must exist, must name no sitemap, and must let
// every crawler fetch every built page under the rules it really follows (each group's longest matching rule wins, an
// Allow winning a tie, with * and $ patterns; scripts/lib/robots.mjs), so `Disallow: /` beside `Allow: /` passes and
// `Disallow: /*` fails; the build has no sitemap*.xml; every page except redirect and error pages has a real robots or
// googlebot meta element with noindex (each page without one is named; markup inside an attribute value doesn't
// count). The host comes from SITE_URL (the site's https origin), which delisted mode requires, since there is no
// sitemap to take it from: a canonical is optional, and one that is there must be on that host like any other, and
// absolute links to that host are checked for trailing slashes. Titles are checked as usual. site-checks.yml (the
// `sites` ruleset) asks for it only when the site repo's SITE_SEARCH Actions variable is exactly `delisted`, and passes
// the repo's SITE_URL variable with it; only platform's tofu sets either, and a PR can't change them. SITE_SEARCH
// unset, or any other value, means indexed, so every other site repo is checked as indexed.

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { blockedPaths, notClosedToEveryCrawler } from './lib/robots.mjs'

import { walkBuild } from './lib/files.mjs'
import { runIfMain, summary } from './lib/report.mjs'

const ERROR_PAGES = new Set(['/404.html', '/500.html'])

/** The three modes: indexed (the default), noindex (a sign-in app kept out of search), delisted (leaving search). */
export const MODES = ['indexed', 'noindex', 'delisted']

/**
 * The mode from the SEO check step's environment: SEARCH=delisted (from SITE_SEARCH) is delisted, INDEXED=false (from
 * the app's site record) is noindex, anything else indexed. Both at once is a contradiction and throws.
 * @param {{ INDEXED?: string, SEARCH?: string }} env
 * @returns {{ mode: string, note?: string }}
 */
export function modeFrom({ INDEXED, SEARCH } = {}) {
  const noindex = INDEXED === 'false'
  if (SEARCH === 'delisted') {
    if (noindex) throw new Error('SEARCH is delisted and INDEXED is false: a site is either delisted or noindex, not both')
    return { mode: 'delisted' }
  }
  const mode = noindex ? 'noindex' : 'indexed'
  // Unset or any other value is indexed (the contract with platform's SITE_SEARCH); say so rather than echo the value.
  return SEARCH ? { mode, note: `SITE_SEARCH is set but is not exactly "delisted", so the site is checked as ${mode}` } : { mode }
}

/** The URL path a built HTML file is served at (the same as axe and the live router). */
export function pagePath(file) {
  if (file === 'index.html') return '/'
  if (file.endsWith('/index.html')) return `/${file.slice(0, -'/index.html'.length)}`
  return `/${file}`
}

/** The built file a URL path answers with, or null. */
export function fileFor(pathname, files) {
  let p
  try {
    p = decodeURIComponent(pathname).replace(/^\/+/, '').replace(/\/+$/, '')
  } catch {
    return null
  }
  for (const candidate of p === '' ? ['index.html'] : [p, `${p}/index.html`]) if (files.has(candidate)) return candidate
  return null
}

export function decodeEntities(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

// Elements whose content is text, never tags: a tag-like string in a script, a style or a textarea is not markup.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

/**
 * The start tags of an HTML page, in order, each { name, attrs } (attribute names lowercased, values decoded, the first
 * of a repeated attribute kept, as browsers do), and the text of each raw-text element as `text`. It reads the markup
 * the way a browser tokenizes it, as far as these checks need: a quoted attribute value is never markup, so
 * `<div data-x='<meta name="robots" content="noindex">'>` holds no meta element, and comments, end tags, doctypes and
 * the content of scripts, styles and other raw-text elements are skipped.
 * @param {string} html
 * @returns {Generator<{ name: string, attrs: Record<string, string>, text?: string }>}
 */
export function* startTags(html) {
  const n = html.length
  const space = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'
  let i = 0
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) return
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    const next = html[lt + 1] ?? ''
    if (next === '!' || next === '?' || (next === '/' && /[A-Za-z]/.test(html[lt + 2] ?? ''))) {
      // A doctype, a bogus comment or an end tag: nothing these checks read, up to the next >.
      const end = html.indexOf('>', lt + 1)
      i = end < 0 ? n : end + 1
      continue
    }
    if (!/[A-Za-z]/.test(next)) {
      i = lt + 1
      continue
    }
    let j = lt + 1
    while (j < n && !space(html[j]) && html[j] !== '/' && html[j] !== '>') j++
    const name = html.slice(lt + 1, j).toLowerCase()
    const attrs = {}
    for (;;) {
      while (j < n && (space(html[j]) || html[j] === '/')) j++
      if (j >= n || html[j] === '>') break
      const a = j
      j++ // an attribute name is at least one character, even "=" or a quote
      while (j < n && !space(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++
      const attr = html.slice(a, j).toLowerCase()
      while (j < n && space(html[j])) j++
      let value = ''
      if (html[j] === '=') {
        j++
        while (j < n && space(html[j])) j++
        const q = html[j]
        if (q === '"' || q === "'") {
          const end = html.indexOf(q, j + 1)
          value = html.slice(j + 1, end < 0 ? n : end)
          j = end < 0 ? n : end + 1
        } else {
          const v = j
          while (j < n && !space(html[j]) && html[j] !== '>') j++
          value = html.slice(v, j)
        }
      }
      if (!(attr in attrs)) attrs[attr] = decodeEntities(value)
    }
    i = j + 1
    const tag = { name, attrs }
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}[\\s/>]`, 'i').exec(html.slice(i))
      const end = close ? i + close.index : n
      tag.text = html.slice(i, end)
      i = end
    }
    yield tag
  }
}

/**
 * The SEO-relevant parts of one page, read from its real elements only (startTags): a tag inside a script, a style,
 * a comment or a quoted attribute value isn't read.
 * @param {string} html
 */
export function parsePage(html) {
  const titles = []
  const canonicals = []
  const links = []
  let noindex = false
  let redirect = false
  for (const { name, attrs: a, text } of startTags(html)) {
    if (name === 'title') titles.push(decodeEntities(text ?? '').replace(/\s+/g, ' ').trim())
    else if (name === 'link' && (a.rel ?? '').toLowerCase().split(/\s+/).includes('canonical')) canonicals.push(a.href ?? '')
    else if (name === 'a' && a.href !== undefined) links.push(a.href)
    else if (name === 'meta') {
      if (/^(robots|googlebot)$/i.test(a.name ?? '') && /(^|[\s,])(noindex|none)($|[\s,])/i.test(a.content ?? '')) noindex = true
      if ((a['http-equiv'] ?? '').toLowerCase() === 'refresh' && /url\s*=/i.test(a.content ?? '')) redirect = true
    }
  }
  return { title: titles[0] ?? '', canonicals, noindex, redirect, links }
}

/** robots.txt's sitemaps, and whether its `User-agent: *` group disallows everything. */
export function parseRobots(text) {
  const sitemaps = []
  let blocksAll = false
  let agents = []
  let inRules = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (!m) continue
    const field = m[1].toLowerCase()
    const value = m[2].trim()
    if (field === 'sitemap') sitemaps.push(value)
    else if (field === 'user-agent') {
      if (inRules) agents = []
      inRules = false
      agents.push(value)
    } else if (field === 'disallow' || field === 'allow') {
      inRules = true
      if (field === 'disallow' && value === '/' && agents.includes('*')) blocksAll = true
    }
  }
  return { sitemaps, blocksAll }
}

/** The <loc>s of a sitemap, and whether it's a sitemap index. */
export function parseSitemap(xml) {
  return {
    index: /<sitemapindex\b/i.test(xml),
    locs: [...xml.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1])),
  }
}

const hasTrailingSlash = (pathname) => pathname.length > 1 && pathname.endsWith('/')

function absolute(href) {
  try {
    return new URL(href)
  } catch {
    return null
  }
}

/**
 * Every problem in a build.
 * @param {{ files: Set<string>, read: (file: string) => string, siteUrl?: string, indexed?: boolean, mode?: string }} build
 *   mode: one of MODES (at the top); without it, indexed: false is noindex mode and anything else indexed
 * @returns {{ origin: string | null, pages: number, sitemapUrls: number, problems: string[] }}
 */
export function checkBuild({ files, read, siteUrl, indexed = true, mode = indexed ? 'indexed' : 'noindex' }) {
  if (!MODES.includes(mode)) throw new Error(`unknown SEO mode ${mode}; one of ${MODES.join(', ')}`)
  const problems = []
  const why = mode === 'noindex' ? 'the site record says indexed: false (a noindex site has no sitemap)' : 'the site is delisted (SITE_SEARCH is delisted: a delisted site has no sitemap)'

  // robots.txt and the site's host.
  let origin = null
  const sitemapFiles = []
  if (!files.has('robots.txt')) problems.push('robots.txt is missing')
  else {
    const robots = parseRobots(read('robots.txt'))
    if (mode === 'noindex') {
      // Noindex mode: shut every crawler out (every group, not just *), and no sitemap anywhere.
      for (const p of notClosedToEveryCrawler(read('robots.txt'))) problems.push(`${p}: it must disallow every crawler, since the site record says indexed: false`)
      if (robots.sitemaps.length) problems.push(`robots.txt names a sitemap, but ${why}`)
    } else if (mode === 'delisted') {
      // Delisted mode: the opposite of noindex for robots.txt (crawlers must fetch each page to see its noindex; the
      // pages are checked below, once they are known), and still no sitemap anywhere.
      if (robots.sitemaps.length) problems.push(`robots.txt names a sitemap, but ${why}`)
    } else {
      if (robots.blocksAll) problems.push('robots.txt disallows / for every crawler (a preview robots.txt must not ship)')
      if (!robots.sitemaps.length) problems.push('robots.txt names no sitemap (add `Sitemap: https://<domain>/sitemap.xml`)')
    }
    for (const s of mode === 'indexed' ? robots.sitemaps : []) {
      const u = absolute(s)
      if (!u || u.protocol !== 'https:') {
        problems.push(`robots.txt names the sitemap ${s}, which is not an absolute https URL`)
        continue
      }
      origin ??= u.origin
      if (u.origin !== origin) problems.push(`robots.txt names sitemaps on two hosts: ${origin} and ${u.origin}`)
      const file = fileFor(u.pathname, files)
      if (!file) problems.push(`robots.txt names ${s}, which is not in the build`)
      else sitemapFiles.push(file)
    }
  }
  if (mode === 'delisted') {
    // No sitemap to take the host from, so it must come from platform (the site repo's SITE_URL variable): without it
    // a canonical on another host, or an absolute same-site link with a trailing slash, would pass unseen.
    const u = siteUrl ? absolute(siteUrl) : null
    if (!siteUrl) problems.push("SITE_URL is not set, but a delisted site's checks need the site's URL to check canonicals and links against (platform sets the site repo's SITE_URL variable with SITE_SEARCH)")
    else if (!u || u.protocol !== 'https:' || u.href !== `${u.origin}/`) problems.push(`SITE_URL is not the site's https origin (https://<domain>, no path)`)
  }
  if (siteUrl) {
    const want = absolute(siteUrl)?.origin
    if (origin && want && origin !== want) problems.push(`robots.txt's sitemap is on ${origin}, not the site's ${want}`)
    origin = want ?? origin
  }
  if (mode !== 'indexed') {
    for (const f of [...files].filter((x) => /(^|\/)sitemap[^/]*\.xml$/.test(x)).sort()) problems.push(`${f} is in the build, but ${why}`)
  }

  // Pages.
  const pages = new Map()
  for (const file of [...files].filter((f) => f.endsWith('.html')).sort()) {
    const page = parsePage(read(file))
    if (!page.redirect) pages.set(pagePath(file), { file, ...page })
  }
  if (mode === 'delisted' && files.has('robots.txt')) {
    // Every page must be fetchable by every crawler, under the rules it actually follows (the longest matching rule,
    // an allow winning a tie), or the crawler never sees that page's noindex and the page stays in its index.
    const urlPaths = new Map([['/', '/'], ...[...pages.keys()].filter((p) => !ERROR_PAGES.has(p)).map((p) => [new URL(p, 'https://site.invalid').pathname, p])])
    const blocked = blockedPaths(read('robots.txt'), [...urlPaths.keys()])
    for (const b of blocked) {
      problems.push(`robots.txt blocks ${urlPaths.get(b.path)} for User-agent: ${b.agent} (${b.rule}), but the site is delisted: crawlers must reach each page to see its noindex and drop it`)
    }
  }
  const titles = new Map()
  for (const [p, page] of pages) {
    if (!page.title) problems.push(`${p} has no <title>`)
    else titles.set(page.title, [...(titles.get(page.title) ?? []), p])

    if (page.canonicals.length > 1) problems.push(`${p} has ${page.canonicals.length} canonicals; a page has one`)
    if (mode === 'delisted' && !page.noindex && !ERROR_PAGES.has(p)) {
      problems.push(`${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`)
    }
    if (mode === 'indexed' && page.canonicals.length === 0 && !page.noindex && !ERROR_PAGES.has(p)) problems.push(`${p} has no canonical`)
    for (const href of page.canonicals) {
      const u = absolute(href)
      if (!u || u.protocol !== 'https:') problems.push(`${p}: the canonical ${href} is not an absolute https URL`)
      else {
        if (origin && u.origin !== origin) problems.push(`${p}: the canonical ${href} is not on ${origin}`)
        if (hasTrailingSlash(u.pathname)) problems.push(`${p}: the canonical ${href} has a trailing slash`)
        if (u.pathname === '/' && p !== '/' && !ERROR_PAGES.has(p)) problems.push(`${p}: the canonical points at the home page`)
      }
    }

    for (const href of page.links) {
      if (/^(#|mailto:|tel:|javascript:|data:|sms:)/i.test(href.trim())) continue
      let u
      try {
        u = new URL(href.trim(), `${origin ?? 'https://site.invalid'}${p}`)
      } catch {
        problems.push(`${p}: the link ${href} is not a valid URL`)
        continue
      }
      const internal = /^\/(?!\/)/.test(href.trim()) || !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href.trim()) || u.origin === origin
      if (internal && hasTrailingSlash(u.pathname)) problems.push(`${p}: the link ${href} has a trailing slash`)
    }
  }
  for (const [title, at] of titles) if (at.length > 1) problems.push(`${at.sort().join(', ')} share the title "${title}"`)

  // The sitemap: every URL built, indexable, on the host, without a trailing slash.
  let sitemapUrls = 0
  const seen = new Set()
  const queue = [...sitemapFiles]
  for (let file = queue.shift(); file; file = queue.shift()) {
    if (seen.has(file)) continue
    seen.add(file)
    const map = parseSitemap(read(file))
    for (const loc of map.locs) {
      const u = absolute(loc)
      if (!u || u.protocol !== 'https:') {
        problems.push(`${file}: ${loc} is not an absolute https URL`)
        continue
      }
      if (origin && u.origin !== origin) problems.push(`${file}: ${loc} is not on ${origin}`)
      const target = fileFor(u.pathname, files)
      if (map.index) {
        if (!target) problems.push(`${file} lists the sitemap ${loc}, which is not in the build`)
        else queue.push(target)
        continue
      }
      sitemapUrls++
      if (hasTrailingSlash(u.pathname)) problems.push(`${file}: ${loc} has a trailing slash`)
      if (!target || !target.endsWith('.html')) problems.push(`${file} lists ${loc}, but no page was built for it`)
      else if (pages.get(pagePath(target))?.noindex) problems.push(`${file} lists ${loc}, which is noindex`)
    }
  }
  if (sitemapFiles.length && sitemapUrls === 0) problems.push('the sitemap lists no pages')

  return { origin, pages: pages.size, sitemapUrls, problems }
}

async function main() {
  const root = path.resolve(process.env.BUILD_DIR ?? 'dist')
  const list = (await walkBuild(root)).map((f) => f.path)
  const text = new Map()
  for (const f of list.filter((x) => /\.(html|xml|txt)$/.test(x))) text.set(f, await readFile(path.join(root, f), 'utf8'))
  let picked
  try {
    picked = modeFrom(process.env)
  } catch (err) {
    console.log(`::error::${err.message}`)
    process.exit(1)
  }
  const { mode, note } = picked
  if (note) console.log(`::warning::${note}`)
  const result = checkBuild({ files: new Set(list), read: (f) => text.get(f) ?? '', siteUrl: process.env.SITE_URL || undefined, mode })
  const host = result.origin ?? 'an unknown host'
  const head = {
    indexed: `${result.pages} pages and ${result.sitemapUrls} sitemap URLs on ${host}`,
    noindex: `${result.pages} pages in noindex mode (the site record says indexed: false) on ${host}`,
    delisted: `${result.pages} pages in delisted mode (SITE_SEARCH is delisted: every page noindex, no sitemap) on ${host}`,
  }[mode]
  if (result.problems.length) {
    for (const p of result.problems.slice(0, 50)) console.log(`::error::${p}`)
    if (result.problems.length > 50) console.log(`::error::and ${result.problems.length - 50} more (see the job summary)`)
    summary(`### SEO check\n\n${head}: ${result.problems.length} problems.\n\n${result.problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  summary(`### SEO check\n\n${head}: no problems.`)
  console.log(`${head}: no problems.`)
}

runIfMain(import.meta.url, main)
