import assert from 'node:assert/strict'
import { test } from 'node:test'

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { allowCoversQueries, asciiTrim, componentPath, crawlPath, decodedRulePath, delistedRobots, GOOGLE_ROBOTS_LIMIT, googleRulePath, normalizeRobotsPath, overrides, requestForms, robotsGroups, ruleMatches, ruleMatchesEveryQuery, ruleMatchesSomeQuery } from './lib/robots.mjs'
import { checkBuild, decodeReferences, delistedRedirect, htmlTokens, modeFrom, parsePage, parseRefresh, parseRobots, parseSitemap, readDelistedPage, refreshActedOn, servedUrls, siteUrlFor } from './seoCheck.mjs'

const page = ({ title = 'Home', canonical = 'https://x.com/', links = [], extra = '' } = {}) =>
  `<!doctype html><html><head><title>${title}</title>${canonical === null ? '' : `<link rel="canonical" href="${canonical}">`}${extra}</head>` +
  `<body>${links.map((l) => `<a href="${l}">x</a>`).join('')}</body></html>`

// A build that passes; each test breaks one thing.
function site(overrides = {}) {
  const files = {
    'index.html': page({ links: ['/', '/about', '/about#team', 'https://other.com/a/', 'mailto:a@x.com', '#top'] }),
    'about/index.html': page({ title: 'About', canonical: 'https://x.com/about' }),
    'private/index.html': page({ title: 'Private', canonical: null, extra: '<meta name="robots" content="noindex">' }),
    'old/index.html': '<meta http-equiv="refresh" content="0; url=/about">',
    '404.html': page({ title: 'Not found', canonical: null }),
    'robots.txt': 'User-agent: *\nAllow: /\n\nSitemap: https://x.com/sitemap-index.xml\n',
    'sitemap-index.xml': '<sitemapindex><sitemap><loc>https://x.com/sitemap-0.xml</loc></sitemap></sitemapindex>',
    'sitemap-0.xml': '<urlset><url><loc>https://x.com/</loc></url><url><loc>https://x.com/about</loc></url></urlset>',
    ...overrides,
  }
  for (const [k, v] of Object.entries(files)) if (v === undefined) delete files[k]
  return checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f] ?? '' })
}

test('a clean build passes, its host taken from robots.txt', () => {
  const r = site()
  assert.deepEqual(r.problems, [])
  assert.equal(r.origin, 'https://x.com')
  assert.equal(r.pages, 4) // the redirect page is skipped
  assert.equal(r.sitemapUrls, 2)
})

test('robots.txt must exist, allow crawlers and name a sitemap in the build', () => {
  assert.match(site({ 'robots.txt': undefined }).problems.join('\n'), /robots\.txt is missing/)
  assert.match(site({ 'robots.txt': 'User-agent: *\nDisallow: /\nSitemap: https://x.com/sitemap-index.xml' }).problems.join('\n'), /disallows \//)
  assert.match(site({ 'robots.txt': 'User-agent: *\nAllow: /' }).problems.join('\n'), /names no sitemap/)
  assert.match(site({ 'robots.txt': 'Sitemap: https://x.com/missing.xml' }).problems.join('\n'), /not in the build/)
  assert.match(site({ 'robots.txt': 'Sitemap: /sitemap-index.xml' }).problems.join('\n'), /not an absolute https URL/)
  assert.deepEqual(parseRobots('User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nAllow: /').blocksAll, false)
})

test('canonicals: one per indexable page, absolute https on the host, no trailing slash, not home elsewhere', () => {
  const problems = (o) => site(o).problems.join('\n')
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: null }) }), /\/about has no canonical/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: '/about' }) }), /not an absolute https URL/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://www.x.com/about' }) }), /not on https:\/\/x\.com/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://x.com/about/' }) }), /trailing slash/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://x.com/' }) }), /points at the home page/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://x.com/about', extra: '<link rel="canonical" href="https://x.com/b">' }) }), /2 canonicals/)
})

test('titles: every page has one, and no two pages share one', () => {
  assert.match(site({ 'about/index.html': page({ title: ' ', canonical: 'https://x.com/about' }) }).problems.join('\n'), /\/about has no <title>/)
  assert.match(site({ 'about/index.html': page({ title: 'Home', canonical: 'https://x.com/about' }) }).problems.join('\n'), /\/, \/about share the title "Home"/)
})

test('no internal link has a trailing slash', () => {
  const problems = site({ 'index.html': page({ links: ['/about/', 'https://x.com/about/#team', 'about/', '//x.com/about/', '/'] }) }).problems
  assert.equal(problems.length, 4)
  assert.ok(problems.every((p) => /trailing slash/.test(p)))
})

test('sitemap URLs are on the host, without a trailing slash, built, and indexable', () => {
  const urlset = (...locs) => `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`
  const problems = (...locs) => site({ 'sitemap-0.xml': urlset(...locs) }).problems.join('\n')
  assert.match(problems('https://x.com/about/'), /has a trailing slash/)
  assert.match(problems('https://other.com/about'), /not on https:\/\/x\.com/)
  assert.match(problems('https://x.com/contact'), /no page was built for it/)
  assert.match(problems('https://x.com/private'), /noindex/)
  assert.match(problems(), /lists no pages/)
  assert.match(site({ 'sitemap-index.xml': '<sitemapindex><sitemap><loc>https://x.com/sitemap-9.xml</loc></sitemap></sitemapindex>' }).problems.join('\n'), /sitemap-9\.xml, which is not in the build/)
  assert.deepEqual(parseSitemap('<urlset><url><loc> https://x.com/a?b=1&amp;c=2 </loc></url></urlset>').locs, ['https://x.com/a?b=1&c=2'])
})

test('SITE_URL, when set, must be the host robots.txt names', () => {
  const files = { 'index.html': page(), 'robots.txt': 'Sitemap: https://x.com/s.xml', 's.xml': '<urlset><url><loc>https://x.com/</loc></url></urlset>' }
  const r = checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f], siteUrl: 'https://y.com' })
  assert.match(r.problems.join('\n'), /not the site's https:\/\/y\.com/)
})

test('tags inside scripts, styles and comments are not read', () => {
  const p = parsePage('<title>A &amp; B</title><script>const s = "<link rel=canonical href=/x/>"</script><!-- <a href="/b/"> --><a href="/c">c</a>')
  assert.deepEqual(p, { title: 'A & B', canonicals: [], noindex: false, redirect: false, links: ['/c'] })
})

// A sign-in app whose platform record says "indexed": false: one SPA shell, shut out of search.
function noindexSite(overrides = {}, opts = {}) {
  const files = {
    'index.html': page({ title: 'App', canonical: null, links: ['/login', '/e/abc#top'] }),
    'robots.txt': '# not for search\nUser-agent: *\nDisallow: /\n',
    ...overrides,
  }
  for (const [k, v] of Object.entries(files)) if (v === undefined) delete files[k]
  return checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f] ?? '', indexed: false, ...opts })
}

test('noindex mode: robots.txt shutting every crawler out, no sitemap and no canonical pass', () => {
  const r = noindexSite()
  assert.deepEqual(r.problems, [])
  assert.equal(r.pages, 1)
  assert.equal(r.sitemapUrls, 0)
  assert.deepEqual(noindexSite({}, { siteUrl: 'https://app.x.com' }).problems, [])
})

test('noindex mode: an indexable robots.txt, a sitemap or a missing robots.txt fails', () => {
  const problems = (o) => noindexSite(o).problems.join('\n')
  assert.match(problems({ 'robots.txt': 'User-agent: *\nAllow: /\n' }), /must disallow every crawler/)
  assert.match(problems({ 'robots.txt': 'User-agent: googlebot\nDisallow: /\n' }), /must disallow every crawler/)
  // A crawler follows its own group only, so one bot's group or an Allow line opens the site to it.
  assert.match(problems({ 'robots.txt': 'User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /\n' }), /group for googlebot doesn't disallow \//)
  assert.match(problems({ 'robots.txt': 'User-agent: *\nDisallow: /\nAllow: /e/\n' }), /group for \* allows \/e\//)
  assert.match(problems({ 'robots.txt': 'User-agent: *\nDisallow: /\nSitemap: https://app.x.com/sitemap.xml\n' }), /names a sitemap/)
  assert.match(problems({ 'sitemap.xml': '<urlset><url><loc>https://app.x.com/</loc></url></urlset>' }), /sitemap\.xml is in the build/)
  assert.match(problems({ 'robots.txt': undefined }), /robots\.txt is missing/)
})

test('noindex mode still checks titles, any canonical and trailing-slash links', () => {
  const problems = (o, opts) => noindexSite(o, opts).problems.join('\n')
  assert.match(problems({ 'index.html': page({ title: '', canonical: null }) }), /\/ has no <title>/)
  assert.match(problems({ 'a/index.html': page({ title: 'App', canonical: null }) }), /share the title "App"/)
  assert.match(problems({ 'index.html': page({ title: 'App', canonical: '/relative' }) }), /not an absolute https URL/)
  assert.match(problems({ 'index.html': page({ title: 'App', canonical: 'https://other.com/' }) }, { siteUrl: 'https://app.x.com' }), /not on https:\/\/app\.x\.com/)
  assert.match(problems({ 'index.html': page({ title: 'App', canonical: null, links: ['/login/'] }) }), /has a trailing slash/)
})

test('indexed mode, the default, still fails a robots.txt that shuts every crawler out', () => {
  const files = { 'index.html': page({ title: 'App', canonical: null }), 'robots.txt': 'User-agent: *\nDisallow: /\n' }
  const r = checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f] })
  assert.match(r.problems.join('\n'), /disallows \/ for every crawler/)
  assert.match(r.problems.join('\n'), /names no sitemap/)
})

// A public site leaving search (SITE_SEARCH=delisted): crawlable, so crawlers see each page's noindex, with no sitemap.
const noindexMeta = '<meta name="robots" content="noindex, follow">'
function delistedSite(overrides = {}, opts = {}) {
  const files = {
    'index.html': page({ title: 'Home', canonical: null, extra: noindexMeta, links: ['/about', '/about#team'] }),
    'about/index.html': page({ title: 'About', canonical: 'https://x.com/about', extra: '<meta name="googlebot" content="noindex">' }),
    'old/index.html': '<meta http-equiv="refresh" content="0; url=/about">',
    '404.html': page({ title: 'Not found', canonical: null }),
    'robots.txt': 'User-agent: *\nAllow: /\n',
    ...overrides,
  }
  for (const [k, v] of Object.entries(files)) if (v === undefined) delete files[k]
  return checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f] ?? '', mode: 'delisted', siteUrl: 'https://x.com', ...opts })
}

test('delisted mode: crawlable robots.txt, no sitemap and every page noindex pass', () => {
  const r = delistedSite()
  assert.deepEqual(r.problems, [])
  assert.equal(r.pages, 3) // the redirect page is skipped; the 404 page needs no noindex
  assert.equal(r.sitemapUrls, 0)
  assert.deepEqual(delistedSite({}, { siteUrl: 'https://x.com' }).problems, [])
  // An empty robots.txt, or one with no rules, blocks nothing.
  assert.deepEqual(delistedSite({ 'robots.txt': '' }).problems, [])
})

test('delisted mode: robots.txt blocking every crawler, a Sitemap line, a sitemap file or a missing robots.txt fails', () => {
  const problems = (o) => delistedSite(o).problems.join('\n')
  assert.match(problems({ 'robots.txt': 'User-agent: *\nDisallow: /\n' }), /robots\.txt blocks \/ \(line 2, Disallow: \/, in as written reading\), but the site is delisted/)
  assert.match(problems({ 'robots.txt': 'User-agent: *\nAllow: /\nSitemap: https://x.com/sitemap-index.xml\n' }), /names a sitemap, but the site is delisted/)
  assert.match(problems({ 'sitemap-index.xml': '<sitemapindex></sitemapindex>' }), /sitemap-index\.xml is in the build, but the site is delisted/)
  assert.match(problems({ 'blog/sitemap-0.xml': '<urlset></urlset>' }), /blog\/sitemap-0\.xml is in the build/)
  assert.match(problems({ 'robots.txt': undefined }), /robots\.txt is missing/)
})

test('delisted mode: each page without noindex is named; redirect and error pages are exempt', () => {
  const r = delistedSite({
    'about/index.html': page({ title: 'About', canonical: 'https://x.com/about' }),
    'contact/index.html': page({ title: 'Contact', canonical: null, extra: '<meta name="robots" content="index, follow">' }),
    '500.html': page({ title: 'Error', canonical: null }),
  })
  assert.deepEqual(r.problems.filter((p) => /is not noindex/.test(p)), [
    '/about is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page',
    '/contact is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page',
  ])
  assert.equal(r.problems.length, 2)
})

test('delisted mode still checks titles, any canonical and trailing-slash links', () => {
  const problems = (o, opts) => delistedSite(o, opts).problems.join('\n')
  assert.match(problems({ 'about/index.html': page({ title: 'Home', canonical: null, extra: noindexMeta }) }), /share the title "Home"/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: '/about', extra: noindexMeta }) }), /not an absolute https URL/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://x.com/about/', extra: noindexMeta }) }), /trailing slash/)
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://y.com/about', extra: noindexMeta }) }, { siteUrl: 'https://x.com' }), /not on https:\/\/x\.com/)
  assert.match(problems({ 'index.html': page({ title: 'Home', canonical: null, extra: noindexMeta, links: ['/about/'] }) }), /has a trailing slash/)
})

test('the mode comes from SEARCH and INDEXED; only an exact "delisted" is delisted', () => {
  assert.deepEqual(modeFrom({}), { mode: 'indexed' })
  assert.deepEqual(modeFrom({ INDEXED: 'true', SEARCH: '' }), { mode: 'indexed' })
  assert.deepEqual(modeFrom({ INDEXED: 'false' }), { mode: 'noindex' })
  assert.deepEqual(modeFrom({ INDEXED: 'true', SEARCH: 'delisted' }), { mode: 'delisted' })
  for (const SEARCH of ['Delisted', 'delisted ', 'noindex', 'yes']) {
    const r = modeFrom({ INDEXED: 'true', SEARCH })
    assert.equal(r.mode, 'indexed')
    assert.match(r.note, /not exactly "delisted"/)
    assert.ok(!r.note.includes(SEARCH)) // the value itself is never echoed into a workflow command
  }
  assert.throws(() => modeFrom({ INDEXED: 'false', SEARCH: 'delisted' }), /either delisted or noindex/)
  assert.throws(() => checkBuild({ files: new Set(), read: () => '', mode: 'hidden' }), /unknown SEO mode/)
})

test('indexed mode still fails a site built for delisting', () => {
  const files = { 'index.html': page({ title: 'Home', canonical: null, extra: noindexMeta }), 'robots.txt': 'User-agent: *\nAllow: /\n' }
  const r = checkBuild({ files: new Set(Object.keys(files)), read: (f) => files[f] })
  assert.match(r.problems.join('\n'), /names no sitemap/)
})

test('robots.txt rules: * and $ patterns match from the start of the path', () => {
  assert.ok(ruleMatches('/', '/about'))
  assert.ok(ruleMatches('/*', '/'))
  assert.ok(ruleMatches('/*.pdf$', '/files/a.pdf'))
  assert.ok(!ruleMatches('/*.pdf$', '/files/a.pdf.html'))
  assert.ok(ruleMatches('/a.b', '/a.b/c') && !ruleMatches('/a.b', '/axb'))
  assert.ok(!ruleMatches('about', '/about'))
  // The noindex mode's reading (robotsGroups) is unchanged: there a Crawl-delay still ends a run of User-agent lines.
  assert.deepEqual(robotsGroups('User-agent: a\nCrawl-delay: 5\nUser-agent: b\nDisallow: /').map((g) => g.agents), [['a'], ['b']])
})

const blocks = (page, line, rule, reading = 'as written') => `robots.txt blocks ${page} (line ${line}, ${rule}, in ${reading} reading), but the site is delisted: crawlers must reach each page to see its noindex and drop it`
// Every URL the router answers from the default delisted build's pages (servedUrls).
const URLS = { '/': ['/', '/index.html', '/index.html/'], about: ['/about', '/about/index.html', '/about/', '/about/index.html/'], old: ['/old', '/old/index.html', '/old/', '/old/index.html/'], 404: ['/404.html', '/404.html/'] }

test('delisted mode: an Allow opens what a Disallow closes only if it is in the same run and at least as long', () => {
  const problems = (robots, o = {}) => delistedSite({ 'robots.txt': robots, ...o }).problems
  // Allow: / outranks Disallow: / (same length, the allow wins), whichever comes first, so every page is crawlable.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /\n'), [])
  assert.deepEqual(problems('User-agent: *\nAllow: /\nDisallow: /\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about\nAllow: /about\n'), [])
  // Disallow: /* is longer than Allow: /, and blocks every URL, redirect and error pages included.
  const all = ['/', ...URLS[404], ...URLS.about, '/index.html', '/index.html/', ...URLS.old] // in the order pages sort
  assert.deepEqual(problems('User-agent: *\nAllow: /\nDisallow: /*\n'), all.map((p) => blocks(p, 3, 'Disallow: /*')))
  // One page closed to one crawler is enough to fail; its group doesn't matter.
  assert.deepEqual(problems('User-agent: *\nAllow: /\n\nUser-agent: Bingbot\nDisallow: /about\n'), URLS.about.map((p) => blocks(p, 5, 'Disallow: /about')))
  // A redirect page and an error page count too.
  assert.deepEqual(problems('User-agent: *\nDisallow: /old\n'), URLS.old.map((p) => blocks(p, 2, 'Disallow: /old')))
  assert.deepEqual(problems('User-agent: *\nDisallow: /404.html\n'), URLS[404].map((p) => blocks(p, 2, 'Disallow: /404.html')))
  // An Allow in another run doesn't count: a blank line, a Crawl-delay, a Sitemap-like or an unknown line, or a
  // User-agent line between them ends the run, since some crawlers end the group there.
  for (const gap of ['\n', 'Crawl-delay: 5\n', 'Host: x.com\n', 'User-agent: *\n', 'Allowed: /\n', 'Allow /\n']) {
    assert.deepEqual(problems(`User-agent: *\nDisallow: /about\n${gap}Allow: /\n`), URLS.about.map((p) => blocks(p, 2, 'Disallow: /about')), JSON.stringify(gap))
  }
  // A comment-only line doesn't end a run.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about\n# open it again\nAllow: /about\n'), [])
  // Google's /index.html fallback is never granted: Allow: /index.html doesn't open /.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /index.html\n').filter((p) => p.includes('blocks / (')), [blocks('/', 2, 'Disallow: /')])
  // Rules before any User-agent line still count (a crawler may apply them).
  assert.deepEqual(problems('Disallow: /about\nUser-agent: *\nAllow: /\n'), URLS.about.map((p) => blocks(p, 1, 'Disallow: /about')))
  // Empty rules match nothing.
  assert.deepEqual(problems('User-agent: *\nDisallow:\n'), [])
})

test('delisted mode: a Disallow some crawler reads as one counts, and nothing opens it', () => {
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  // Google's misspellings, prefixes and a missing colon: read as Disallow, each in a run of its own.
  for (const line of ['Dissallow: /about', 'disallowed: /about', 'Disallow /about']) {
    assert.deepEqual(problems(`User-agent: *\n${line}\nAllow: /about\n`), URLS.about.map((p) => blocks(p, 2, line)), line)
  }
  // A value without a leading slash is also read with one.
  assert.deepEqual(problems('User-agent: *\nDisallow: about\n'), URLS.about.map((p) => blocks(p, 2, 'Disallow: about')))
  // Any sitemap key a crawler reads is still caught.
  assert.match(problems('User-agent: *\nAllow: /\nSite-map: https://x.com/sitemap.xml\n').join('\n'), /names a sitemap, but the site is delisted/)
})

test('delisted mode: a URL passes only if every reading of the rule path lets it through', () => {
  assert.equal(normalizeRobotsPath('/café'), '/caf%C3%A9')
  assert.equal(normalizeRobotsPath('/caf%c3%a9'), '/caf%C3%A9')
  assert.equal(normalizeRobotsPath('/%61bout/%2f*$'), '/about/%2F*$') // RFC 9309 decodes an unreserved character only
  assert.equal(googleRulePath('/café/%61bout/%2f'), '/caf%C3%A9/%61bout/%2F') // Google escapes, never decodes
  assert.equal(crawlPath('/café'), '/caf%C3%A9')
  assert.equal(crawlPath('/a b/100%'), '/a%20b/100%25')
  const problems = (robots, o = {}) => delistedSite({ 'robots.txt': robots, ...o }).problems
  // An Allow written encoded opens /about for RFC 9309, which decodes it, but not for Google, which doesn't.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about\nAllow: /%61bout\n'), URLS.about.map((p) => blocks(p, 2, 'Disallow: /about')))
  // An encoded Disallow closes /about for RFC 9309 alone, and that is enough.
  assert.deepEqual(problems('User-agent: *\nDisallow: /%61bout\n'), URLS.about.map((p) => blocks(p, 2, 'Disallow: /%61bout', "RFC 9309's")))
  // A non-ASCII path: blocked however the rule is written.
  const cafe = { 'café/index.html': page({ title: 'Café', canonical: null, extra: noindexMeta }) }
  const cafeUrls = ['/café', '/café/index.html', '/café/', '/café/index.html/']
  for (const [rule, reading] of [['/café', "Google's"], ['/caf%C3%A9', 'as written'], ['/caf%c3%a9', 'as written'], ['/caf*', 'as written']]) {
    assert.deepEqual(problems(`User-agent: *\nDisallow: ${rule}\n`, cafe), cafeUrls.map((p) => blocks(p, 2, `Disallow: ${rule}`, reading)), rule)
  }
  // An Allow that opens it in some readings only: written unencoded, a reader comparing as written never matches it.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /café\n', cafe).filter((p) => p.includes('/café')).length, cafeUrls.length)
  assert.deepEqual(problems('User-agent: *\nDisallow: /cafe\n', cafe), [])
})

test('delisted mode: every URL the router answers from a page must be crawlable, trailing-slash forms included', () => {
  assert.deepEqual(servedUrls('index.html'), ['/', '/index.html', '/index.html/'])
  assert.deepEqual(servedUrls('about/index.html'), ['/about', '/about/index.html', '/about/', '/about/index.html/'])
  assert.deepEqual(servedUrls('legacy.htm'), ['/legacy.htm', '/legacy.htm/'])
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  // /about/ 301s to /about: a crawler shut out of /about/ never learns that, and the URL stays indexed.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about/\n'), ['/about/index.html', '/about/', '/about/index.html/'].map((p) => blocks(p, 2, 'Disallow: /about/')))
  // Every trailing-slash form but /, and every page with a query ending in a slash (/about?x/).
  assert.deepEqual(problems('User-agent: *\nDisallow: /*/$\n').length, 13)
  assert.deepEqual(problems('User-agent: *\nDisallow: /index.html\n'), ['/index.html', '/index.html/'].map((p) => blocks(p, 2, 'Disallow: /index.html')))
})

test('delisted mode needs the site origin from SITE_URL, and checks canonicals and absolute links against it', () => {
  const problems = (o, opts) => delistedSite(o, opts).problems.join('\n')
  assert.match(problems({}, { siteUrl: undefined }), /SITE_URL is not set, but a delisted site's checks need the site's URL/)
  assert.match(problems({}, { siteUrl: '' }), /SITE_URL is not set/)
  for (const siteUrl of ['http://x.com', 'https://x.com/about', 'x.com', 'https://x.com/?a=1']) {
    assert.match(problems({}, { siteUrl }), /SITE_URL is not the site's https origin/, siteUrl)
  }
  assert.deepEqual(delistedSite({}, { siteUrl: 'https://x.com/' }).problems, [])
  // A canonical on another host fails, though there is no sitemap to take the host from.
  assert.match(problems({ 'about/index.html': page({ title: 'About', canonical: 'https://www.x.com/about', extra: noindexMeta }) }), /\/about: the canonical https:\/\/www\.x\.com\/about is not on https:\/\/x\.com/)
  // An absolute link to the site with a trailing slash fails; one to another site doesn't.
  const links = (l) => problems({ 'index.html': page({ title: 'Home', canonical: null, extra: noindexMeta, links: l }) })
  assert.match(links(['https://x.com/about/']), /\/: the link https:\/\/x\.com\/about\/ has a trailing slash/)
  assert.doesNotMatch(links(['https://other.com/about/']), /trailing slash/)
})

test('only delisted mode sees the delisted site URL; indexed and noindex read SITE_URL as before', () => {
  assert.equal(siteUrlFor('delisted', { DELISTED_SITE_URL: 'https://x.com', SITE_URL: 'https://y.com' }), 'https://x.com')
  assert.equal(siteUrlFor('delisted', { SITE_URL: 'https://y.com' }), undefined)
  assert.equal(siteUrlFor('indexed', { DELISTED_SITE_URL: 'https://x.com' }), undefined)
  assert.equal(siteUrlFor('noindex', { DELISTED_SITE_URL: 'https://x.com' }), undefined)
  assert.equal(siteUrlFor('indexed', { SITE_URL: 'https://y.com', DELISTED_SITE_URL: 'https://x.com' }), 'https://y.com')
  assert.equal(siteUrlFor('indexed', { SITE_URL: '' }), undefined)

  // End to end: an indexed site whose sitemap is on x.com passes whatever site-url ci-site was handed, a case variant
  // of SITE_SEARCH included (it is indexed, with a warning); the same site-url makes a delisted build check against it.
  const dir = mkdtempSync(path.join(tmpdir(), 'seo-'))
  try {
    const build = (files) => {
      rmSync(path.join(dir, 'dist'), { recursive: true, force: true })
      for (const [f, body] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, 'dist', f)), { recursive: true })
        writeFileSync(path.join(dir, 'dist', f), body)
      }
    }
    const run = (env) => spawnSync(process.execPath, [new URL('./seoCheck.mjs', import.meta.url).pathname], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })
    build({
      'index.html': page({ links: ['/about'] }),
      'about/index.html': page({ title: 'About', canonical: 'https://x.com/about' }),
      'robots.txt': 'User-agent: *\nAllow: /\nSitemap: https://x.com/sitemap.xml\n',
      'sitemap.xml': '<urlset><url><loc>https://x.com/</loc></url><url><loc>https://x.com/about</loc></url></urlset>',
    })
    for (const env of [{ DELISTED_SITE_URL: 'https://y.com' }, { SEARCH: '', DELISTED_SITE_URL: 'https://y.com' }, { SEARCH: 'Delisted', DELISTED_SITE_URL: 'https://y.com' }]) {
      const r = run(env)
      assert.equal(r.status, 0, `${JSON.stringify(env)}\n${r.stdout}${r.stderr}`)
      assert.match(r.stdout, /2 pages and 2 sitemap URLs on https:\/\/x\.com: no problems/)
    }
    assert.match(run({ SEARCH: 'Delisted' }).stdout, /::warning::SITE_SEARCH is set but is not exactly "delisted"/)
    build({
      'index.html': page({ title: 'Home', canonical: 'https://x.com/', extra: noindexMeta }),
      'robots.txt': 'User-agent: *\nAllow: /\n',
    })
    const delisted = run({ SEARCH: 'delisted', DELISTED_SITE_URL: 'https://y.com', SITE_URL: 'https://x.com' })
    assert.equal(delisted.status, 1)
    assert.match(delisted.stdout, /::error::\/: the canonical https:\/\/x\.com\/ is not on https:\/\/y\.com/)
    const ok = run({ SEARCH: 'delisted', DELISTED_SITE_URL: 'https://x.com' })
    assert.equal(ok.status, 0, ok.stdout)
    assert.match(ok.stdout, /1 pages in delisted mode .* on https:\/\/x\.com: no problems/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a noindex directive counts only from a real robots or googlebot meta element', () => {
  const fake = '<meta name="robots" content="noindex">'
  const r = delistedSite({
    'about/index.html': page({ title: 'About', canonical: null, extra: `<div data-example='${fake}'></div>` }),
    'contact/index.html': page({ title: 'Contact', canonical: null, extra: `<style>x{}</style><script>let m = '${fake}'</script><!-- ${fake} -->` }),
    'team/index.html': page({ title: 'Team', canonical: null }).replace('</body>', `<textarea>${fake}</textarea></body>`),
  })
  assert.deepEqual(r.problems, ['/about', '/contact', '/team'].map((p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`))
  // Real elements still count, however they are written, with or without <html> and <head> tags.
  for (const tag of ["<META NAME=robots CONTENT='noindex'>", '<meta content="nofollow, noindex" name="googlebot" />', '<meta\nname="robots"\ncontent="none">']) {
    assert.equal(readDelistedPage(`<head>${tag}</head>`).noindex, true, tag)
    assert.equal(readDelistedPage(`<!doctype html><title>T</title>${tag}<p>body`).noindex, true, tag)
  }
  // A canonical or a link inside an attribute value isn't one either.
  const p = readDelistedPage(`<body><div data-x='<link rel="canonical" href="https://y.com/"><a href="/b/">'><a href="/a">a</a></div>`)
  assert.deepEqual(p.canonicals, [])
  assert.deepEqual(p.links, ['/a'])
})

test('delisted mode: inert markup is not the page\'s, and an active noindex meta counts in the head or the body', () => {
  const meta = '<meta name="robots" content="noindex">'
  const refresh = '<meta http-equiv="refresh" content="0; url=/about">'
  const head = (inner, body = '') => `<!doctype html><html><head><title>T</title>${inner}</head><body>${body}</body></html>`
  for (const [why, html] of [
    ['inside a template', head(`<template>${meta}</template>`)],
    ['inside a nested template', head(`<template><template></template>${meta}</template>`)],
    ['inside noscript', head(`<noscript>${meta}</noscript>`)],
    ['inside a body template', head('', `<template>${meta}</template>`)],
    ['inside a body noscript', head('', `<noscript>${meta}</noscript>`)],
    ['inside a textarea', head('', `<textarea>${meta}</textarea>`)],
    ['inside a select', head('', `<select>${meta}</select>`)],
    ['inside a select with an option', head('', `<select><option>a</option>${meta}</select>`)],
    // A `</select>` in a template doesn't close the select outside it.
    ['after a template\'s </select>', head('', `<select><template></select></template>${meta}</select>`)],
    ['after a template\'s <input>', head('', `<select><template><input></template>${meta}</select>`)],
    ['after a select closed while its svg is open', head('', `<select><svg></select>${meta}`)],
    // With no <body> tag, text or element that sets frameset-ok to not ok before it, a <frameset> throws the implied
    // body away, its metas with it.
    ['in an implied body a frameset replaces', `<head><title>T</title></head><div>${meta}</div><frameset></frameset>`],
    ['in an implied body before a frameset, with no head tags', `<title>T</title><p>${meta}<frameset></frameset>`],
    ['in an implied body before a frameset in a <foreignObject>', `<title>T</title><div>${meta}<svg><foreignObject><frameset></frameset></foreignObject></svg></div>`],
    ['in an implied body before a frameset, after a hidden input', `<title>T</title><input type=HIDDEN>${meta}<frameset></frameset>`],
    // frameset-ok reads text as decoded: a reference to a space (or a tab, or a NUL, which the body ignores) leaves it ok.
    ['in an implied body before a frameset, after a space written as a reference', `<title>T</title><div>&#32;</div>${meta}<frameset></frameset>`],
    ['in an implied body before a frameset, after a tab written as a named reference', `<title>T</title><div>&Tab;&#x0A;</div>${meta}<frameset></frameset>`],
    ['in an implied body before a frameset, after a NUL', `<title>T</title><div>\0</div>${meta}<frameset></frameset>`],
    ['in an implied body before a frameset, after a CDATA space in an svg', `<title>T</title><svg><![CDATA[ ]]></svg>${meta}<frameset></frameset>`],
    // An <option> or a <p> left open closes with its select or div, but a <span> or a <b> left open in a <p> or a <li>
    // isn't closed by the reader on the way (a <b> is reopened later), so it stays unsure.
    ['after a <foreignObject> whose p holds an open b at </div>', head('', `<svg><foreignObject><div><p><b>x</div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose heading is closed by another heading', head('', `<svg><foreignObject><h1>x</h2></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose select holds an option and is closed by </div>', head('', `<svg><foreignObject><div><select><option>A</div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose table row holds a div', head('', `<svg><foreignObject><table><tr><div></div></tr></table></foreignObject></svg>${meta}`)],
    // After `</head>` a <noscript> starts the body, so the meta after it is the body's, and the frameset drops it.
    ['in an implied body after </head> and a noscript, before a frameset', `<head><title>T</title></head><noscript></noscript>${meta}<frameset></frameset>`],
    ['inside an SVG <foreignObject>', head('', `<svg><foreignObject><div>${meta}</div></foreignObject></svg>`)],
    ['inside a MathML text integration point', head('', `<math><mi><b>${meta}</b></mi></math>`)],
    // HTML's rules keep a <foreignObject> open while an HTML element in it is (`</foreignObject>` is ignored then).
    ['after a <foreignObject> left with an open element', head('', `<svg><foreignObject><p></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose elements close out of order', head('', `<svg><foreignObject><b><i></b></i></foreignObject></svg>${meta}`)],
    // Inside a <foreignObject> a <style> is HTML raw text, so the `</foreignObject></svg>` and the meta are its text.
    ['inside a <foreignObject>\'s style', head('', `<svg><foreignObject><style></foreignObject></svg>${meta}</style></foreignObject></svg>`)],
    ['inside a <foreignObject>\'s textarea', head('', `<svg><foreignObject><textarea></foreignObject></svg>${meta}</textarea></foreignObject></svg>`)],
    // Right inside a <foreignObject> the current node is SVG, so a CDATA section is text there.
    ['inside a <foreignObject>\'s CDATA section', head('', `<svg><foreignObject><![CDATA[></foreignObject></svg>${meta}]]></foreignObject></svg>`)],
    // A table or select inside an integration point is followed only while it holds its own parts: anything else
    // right inside a table there is foster-parented, and a table left open keeps HTML in its table modes.
    ['after a <foreignObject> table holding a div', head('', `<svg><foreignObject><table><div></div></table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> table holding text', head('', `<svg><foreignObject><table>x</table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> table left open', head('', `<svg><foreignObject><table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> select holding a b', head('', `<svg><foreignObject><select><b></b></select></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding a template', head('', `<svg><foreignObject><template></template></foreignObject></svg>${meta}`)],
    ['after a MathML <title> with markup', head('', `<math><title><b></b></title></math>${meta}`)],
    // Raw text and CDATA in nested foreign content and in MathML text integration points: the meta is text there.
    ['inside a CDATA section in an svg in a <foreignObject>', head('', `<svg><foreignObject><div><svg><![CDATA[${meta}]]></svg></div></foreignObject></svg>`)],
    ['inside a style in a MathML <mtext>', head('', `<math><mtext><style>${meta}</style></mtext></math>`)],
    ['inside a textarea in an <mi> in a <foreignObject>', head('', `<svg><foreignObject><math><mi><textarea>${meta}</textarea></mi></math></foreignObject></svg>`)],
    // A nested svg left open keeps the reader from trusting what closes after it.
    ['after a <foreignObject> whose nested svg is cut off by `</div>`', head('', `<svg><foreignObject><div><svg><g></div></foreignObject></svg><style>${meta}</style>`)],
    // `</p>` breaks out of SVG, so the <style> after it is HTML raw text, which the reader doesn't model.
    ['after </p> in an svg', head('', `<svg></p><style>${meta}</style></svg>`)],
    // `</div>` closes the div the svg sits in, and the svg with it.
    ['after an end tag that closes foreign content another way', head('', `<div><svg></div><style>${meta}</style>`)],
  ]) {
    assert.equal(readDelistedPage(html).noindex, false, why)
  }
  // An active meta counts wherever a browser puts it: in the body, after </head>, or breaking out of an <svg>.
  for (const [why, html] of [
    ['in the body', head('', meta)],
    ['after </head>', head('').replace('<body>', `${meta}<body>`)],
    ['after an element that ends the head', head(`<div></div>${meta}`)],
    ['after text that ends the head', head(`hello ${meta}`)],
    ['breaking out of an svg', head('', `<svg>${meta}</svg>`)],
    ['after a closed svg', head('', `<svg><g><path d="M0 0"></g></svg>${meta}`)],
    ['after an svg <title> holding text only', head('', `<svg><title>Icon</title></svg>${meta}`)],
    ['after a closed math', head('', `<math><mi>x</mi></math>${meta}`)],
    // A <select> holds no meta, but `</select>` always closes it, so one after it counts.
    ['after a select', head('', `<select></select>${meta}`)],
    ['after a select with options', head('', `<select name=s><option value=a>A</option><optgroup label=g><option>B</optgroup></select>${meta}`)],
    ['after a select in a template', head('', `<template><select></template>${meta}`)],
    // An <input>, <keygen>, <textarea> or <select> start tag closes an open select before its `</select>`.
    ['after an input in a select', head('', `<select><input>${meta}</select>`)],
    ['after a keygen in a select', head('', `<select><option>a<keygen>${meta}`)],
    ['after a textarea in a select', head('', `<select><textarea>x</textarea>${meta}</select>`)],
    ['after a select in a select', head('', `<select><select>${meta}</select>`)],
    // An explicit <body>, text, or an element like <img> or <select> sets frameset-ok to not ok, so a later
    // <frameset> is ignored and the body stays.
    ['in the body of a frameset page', head('', meta).replace('</body>', '</body><frameset></frameset>')],
    ['in the body before a frameset', `<head><title>T</title></head><body>${meta}<frameset></frameset>`],
    ['in the body before a frameset in a <foreignObject>', head('', `${meta}<svg><foreignObject><frameset></frameset></foreignObject></svg>`)],
    ['in an implied body after text, before a frameset', `<title>T</title><p>hello</p>${meta}<frameset></frameset>`],
    ['in an implied body after an img, before a frameset', `<title>T</title><div><img src=a.png></div>${meta}<frameset></frameset>`],
    ['in an implied body after a select, before a frameset', `<title>T</title><select></select>${meta}<frameset></frameset>`],
    ['in an implied body after an input, before a frameset', `<title>T</title><input type=text>${meta}<frameset></frameset>`],
    // An HTML <img> inside an integration point sets frameset-ok too, and so does a reference to a letter, or a
    // CDATA section's text (not decoded: `&#32;` there is five characters).
    ['in an implied body after an img in a closed <foreignObject>, before a frameset', `<title>T</title><svg><foreignObject><img src=a.png></foreignObject></svg>${meta}<frameset></frameset>`],
    ['in an implied body after a letter written as a reference, before a frameset', `<title>T</title><div>&#120;</div>${meta}<frameset></frameset>`],
    ['in an implied body after a CDATA reference in an svg, before a frameset', `<title>T</title><svg><![CDATA[&#32;]]></svg>${meta}<frameset></frameset>`],
    // A meta right after `</head>` goes in the head (HTML's after-head rules), so a later <frameset> doesn't drop it.
    ['after </head>, before a frameset', `<head><title>T</title></head>${meta}<frameset></frameset>`],
    ['after </head> and whitespace and a link, before a frameset', `<head><title>T</title></head>\n<link rel=icon href=/i.png> ${meta}<frameset></frameset>`],
    // Whitespace written as a character reference is whitespace to tree construction: it keeps after-head mode.
    ['after </head> and a space written as a reference, before a frameset', `<head><title>T</title></head>&#32;${meta}<frameset></frameset>`],
    ['after </head> and a tab and a newline written as references, before a frameset', `<head><title>T</title></head>&Tab;&#x0A;${meta}<frameset></frameset>`],
    // A letter written as a reference there starts the body, and as text it sets frameset-ok to not ok too.
    ['in an implied body after </head> and a letter written as a reference, before a frameset', `<head><title>T</title></head>&#120;${meta}<frameset></frameset>`],
    // A <template> sets frameset-ok to not ok as it opens (HTML's in-head rule, which the body uses too), so a
    // <frameset> after it, inside it or not, is ignored and the body stays.
    ['in an implied body before a frameset in a template', `<title>T</title><div></div>${meta}<template><frameset></frameset></template>`],
    ['in an implied body after a template, before a frameset', `<title>T</title><div></div>${meta}<template></template><frameset></frameset>`],
    ['in an implied body after a head template, before a frameset', `<head><title>T</title><template></template></head><div></div>${meta}<frameset></frameset>`],
    // A table or a select inside an integration point that closes as it opened leaves HTML in the body again.
    ['after a <foreignObject> holding a table', head('', `<svg><foreignObject><table></table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding a table with rows and cells', head('', `<svg><foreignObject><table><tbody><tr><td><b>x</b></td><th>y</th></tr></tbody><tr> <td></td></tr></table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding a select', head('', `<svg><foreignObject><select></select></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding a select with options', head('', `<svg><foreignObject><select><optgroup label=g><option>a</option></optgroup></select></foreignObject></svg>${meta}`)],
    ['after a MathML <mtext> holding a table', head('', `<math><mtext><table><tr><td>1</td></tr></table></mtext></math>${meta}`)],
    // The end tags HTML implies inside an integration point: an <option> or <optgroup> at `</select>`, the cells, rows
    // and sections at `</table>` (and the <tbody> and <tr> HTML adds for a bare <td>), a <p>, <li>, <dd> or <dt>
    // closed by the next one or by its parent's end tag, and a <span> at `</div>`.
    ['after a <foreignObject> select whose option is closed by </select>', `<body><svg><foreignObject><select><option>A</select></foreignObject></svg>${meta}`],
    ['after a <foreignObject> select whose options close each other', head('', `<svg><foreignObject><select><option>A<option>B<optgroup label=g><option>C<optgroup label=h><option>D</optgroup></select></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> table whose row and cell close at </table>', head('', `<svg><foreignObject><table><tr><td><p>x</table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> table of bare cells', head('', `<svg><foreignObject><table><td>a<td><b>b</b><th>c<tr><td>d</tr></table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> table with a caption, columns and sections', head('', `<svg><foreignObject><table><caption>c<col><colgroup><col></colgroup><thead><tr><th>h<tbody><tr><td>x</tbody><tfoot><td>f</table></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose p is closed by </div>', head('', `<svg><foreignObject><div><p>x</div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose p is closed by a div', head('', `<svg><foreignObject><p>a<div>b</div><p>c<p>d</p></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose span is closed by </div>', head('', `<svg><foreignObject><div><span>x</div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose list items close each other', head('', `<svg><foreignObject><ul><li>a<li><p>b</ul><dl><dt>t<dd>d<dt>u</dl></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> whose heading is closed by a heading', head('', `<svg><foreignObject><h1>a<h2>b</h2></foreignObject></svg>${meta}`)],
    // HTML inside an SVG <foreignObject> (or an SVG <title> or <desc>) is followed element by element.
    ['after an SVG <foreignObject> with markup', head('', `<svg><foreignObject><div></div></foreignObject></svg>${meta}`)],
    ['after an SVG <foreignObject> with nested markup and voids', head('', `<svg><foreignObject><div class=x><p>Hi <b>there</b><br><img src=a.png/></p><style>p{}</style><a href="/a">a</a></div></foreignObject></svg>${meta}`)],
    ['after an SVG <title> with markup', head('', `<svg><title><b>Icon</b></title><desc><i>d</i></desc></svg>${meta}`)],
    ['breaking out of an svg after a <foreignObject> with markup', head('', `<svg><foreignObject><span></span></foreignObject><g></g>${meta}</svg>`)],
    // Inside an HTML element there the current node is HTML, so `<![CDATA[` is a bogus comment that ends at the first >.
    ['after a <foreignObject> div with a bogus CDATA comment', head('', `<svg><foreignObject><div><![CDATA[></div>]]></foreignObject></svg>${meta}`)],
    // SVG and MathML inside an integration point are followed too, through their close.
    ['after a <foreignObject> holding an svg', head('', `<svg><foreignObject><div><svg></svg></div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding an svg with its own <foreignObject>', head('', `<svg><foreignObject><div><svg><g><foreignObject><p>x</p></foreignObject></g></svg></div></foreignObject></svg>${meta}`)],
    ['after a <foreignObject> holding a self-closed svg and a math', head('', `<svg><foreignObject><svg/><math><mi><b>x</b></mi></math></foreignObject></svg>${meta}`)],
    // HTML inside a MathML text integration point (<mi>, <mo>, <mn>, <ms>, <mtext>) is followed like a <foreignObject>'s.
    ['after a closed MathML <mtext> with markup', head('', `<math><mtext><span>x</span></mtext></math>${meta}`)],
    ['after a MathML text integration point with markup', head('', `<math><mi><b></b></mi></math>${meta}`)],
    ['after a MathML <mi> holding an svg', head('', `<math><mrow><mi><svg><g></g></svg></mi><mo>+</mo></mrow></math>${meta}`)],
    // A <p> breaks out of the svg up to the <mtext>, so the svg and its <g> close and the <p> goes in the <mtext>.
    ['after a tag that breaks out of an svg nested in a MathML <mtext>', head('', `<math><mtext><svg><g><p>x</p></mtext></math>${meta}`)],
    ['inside a table', head('', `<table><tr><td>x</td></tr>${meta}</table>`)],
    ['after the body and html end tags', `${head('')}${meta}`],
  ]) {
    assert.equal(readDelistedPage(html).noindex, true, why)
  }
  // A refresh still counts only in the head.
  assert.equal(readDelistedPage(head('', refresh)).refresh, null)
  assert.equal(readDelistedPage(head(`<div></div>${refresh}`)).refresh, null)
  // A refresh after `</head>` goes in the head, but isn't read (it can only fail a page: the page then needs noindex).
  assert.equal(readDelistedPage(head('').replace('<body>', `${refresh}<body>`)).refresh, null)
  // End to end: a page whose only noindex is in its body passes; one whose body meta is inert is named.
  assert.deepEqual(delistedSite({ 'team/index.html': head('', `<p>Team</p>${meta}`).replace('<title>T</title>', '<title>Team</title>') }).problems, [])
  assert.deepEqual(delistedSite({ 'team/index.html': head('', `<template>${meta}</template>`).replace('<title>T</title>', '<title>Team</title>') }).problems, ['/team is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page'])
  // A template's meta refresh doesn't make the page a redirect, so the page is checked, and named without its noindex.
  assert.equal(readDelistedPage(head(`<template>${refresh}</template>`)).refresh, null)
  assert.deepEqual(readDelistedPage(head(refresh)).refresh, { delay: 0, url: '/about' })
  const r = delistedSite({
    'team/index.html': head(`<template>${meta}</template>`),
    'old/index.html': head(`<template>${refresh}</template>`).replace('<title>T</title>', '<title>Old</title>'),
  })
  assert.deepEqual(r.problems, ['/old', '/team'].map((p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`))
  // Whitespace, comments and the head's own elements keep the head open; a real meta after them counts.
  assert.equal(readDelistedPage(head(`\n  <!-- x --><link rel="icon" href="/i.png"><script>let a = '<div>'</script><style>p{}</style><template><div></div></template>${meta}`)).noindex, true)
  // An SVG <title> isn't the page's title.
  assert.equal(readDelistedPage(`<body><svg><title>Icon</title></svg></body>`).title, '')
})

test('indexed and noindex modes read pages exactly as before; only delisted mode uses the new reader', () => {
  // The old reader stops a tag at its first >, so it never sees this href; delisted mode's reader does.
  const tricky = '<a title="a > b" href="/about/">x</a>'
  assert.deepEqual(parsePage(tricky).links, [])
  assert.deepEqual(readDelistedPage(tricky).links, ['/about/'])
  const indexed = site({ 'about/index.html': page({ title: 'About', canonical: 'https://x.com/about' }).replace('</body>', `${tricky}</body>`) })
  assert.deepEqual(indexed.problems, [])
  const delisted = delistedSite({ 'about/index.html': page({ title: 'About', canonical: null, extra: noindexMeta }).replace('</body>', `${tricky}</body>`) })
  assert.deepEqual(delisted.problems, ['/about: the link /about/ has a trailing slash'])
})

test('htmlTokens reads tags and attributes the way a browser does', () => {
  const tokens = [...htmlTokens('<!doctype html><a href=/x/ title="a > b" data-q=\'"\' HREF="/dup">t</a><br/><img src="i.png"/><title>A <b> &amp; B</title><p>')]
  const starts = tokens.filter((t) => t.type === 'start')
  assert.deepEqual(starts.map((t) => t.name), ['a', 'br', 'img', 'title', 'p'])
  assert.deepEqual(starts[0].attrs, { href: '/x/', title: 'a > b', 'data-q': '"' }) // the first href wins
  assert.equal(starts[1].selfClosing, true)
  assert.equal(starts[2].attrs.src, 'i.png')
  assert.equal(starts[3].text, 'A <b> & B') // title is RCDATA: tags are text, references decoded
  assert.deepEqual(tokens.filter((t) => t.type === 'end').map((t) => t.name), ['a', 'title'])
  assert.deepEqual(tokens.filter((t) => t.type === 'text').map((t) => t.data), ['t'])
  assert.equal(readDelistedPage('<title>A <b> &amp; B</title>').title, 'A <b> & B')
  // Empty comments end where browsers end them.
  assert.deepEqual([...htmlTokens('<!--><p><!---><i>')].map((t) => t.name), ['p', 'i'])
})

test('site-checks passes SITE_URL through ci-site to the SEO check only for a delisted site', () => {
  const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')
  const siteChecks = workflow('site-checks.yml')
  const ciJob = siteChecks.slice(siteChecks.indexOf('\n  ci:\n'), siteChecks.indexOf('\n  axe:\n'))
  assert.match(ciJob, /\n {4}with:\n {6}search: \$\{\{ vars\.SITE_SEARCH \}\}\n {6}site-url: \$\{\{ vars\.SITE_SEARCH == 'delisted' && vars\.SITE_URL \|\| '' \}\}\n/)
  // The job names and if: guards the ruleset requires by name are unchanged.
  assert.match(siteChecks, /\n {2}ci:\n {4}if: github\.repository != 'CoderizeHQ\/actions'\n {4}uses: CoderizeHQ\/actions\/\.github\/workflows\/ci-site\.yml@v1\n/)
  assert.match(siteChecks, /\n {2}axe:\n {4}if: github\.repository != 'CoderizeHQ\/actions'\n/)
  const ciSite = workflow('ci-site.yml')
  assert.match(ciSite, /\n {6}site-url:\n {8}description: [^\n]+\n {8}type: string\n {8}default: ''\n/)
  const seoStep = ciSite.slice(ciSite.indexOf('- name: SEO check'))
  assert.match(seoStep, /\n {10}SEARCH: \$\{\{ inputs\.search \}\}\n {10}DELISTED_SITE_URL: \$\{\{ inputs\.site-url \}\}\n/)
  assert.doesNotMatch(seoStep.slice(0, seoStep.indexOf('run:')), /\n {10}SITE_URL:/)
  assert.match(seoStep, /run: node actions\/scripts\/seoCheck\.mjs\n/)
})

test('delisted mode reads a page with HTML parsing rules: a template slash, a tag cut off at the end, character references', () => {
  const meta = '<meta name="robots" content="noindex">'
  const head = (inner) => `<!doctype html><html><head><title>T</title>${inner}</head><body></body></html>`
  // HTML ignores the slash on <template/>: the template is open until </template>, so its meta is inert.
  assert.equal(readDelistedPage(head(`<template/>${meta}</template>`)).noindex, false)
  assert.equal(readDelistedPage(head(`<template/>x</template>${meta}`)).noindex, true)
  // A tag the page ends inside is dropped, as a browser drops it.
  assert.equal(readDelistedPage('<head><title>T</title><meta name="robots" content="noindex"').noindex, false)
  assert.equal(readDelistedPage('<head><title>T</title><meta name="robots" content="noindex').noindex, false)
  assert.deepEqual([...htmlTokens('<p>a<meta name=robots')].map((t) => t.type), ['start', 'text'])
  // Character references are decoded in attribute values: numeric with or without ;, and named ones a browser knows.
  for (const content of ['&#110;oindex', '&#x6E;oindex', '&#x6e;oindex', '&#110oindex', 'nofollow&comma;noindex', 'nofollow&NewLine;noindex']) {
    assert.equal(readDelistedPage(head(`<meta name="robots" content="${content}">`)).noindex, true, content)
  }
  assert.equal(decodeReferences('&#0;&#xD800;&#x110000;&unknown;&amp;'), '���&unknown;&')
  // A reference it doesn't know is left as written, so the page fails rather than passes.
  assert.equal(readDelistedPage(head('<meta name="robots" content="nofollow&bogus;noindex">')).noindex, false)
  // The robots name must be exact (any case): a padded one may not be read as robots, so it doesn't count.
  assert.equal(readDelistedPage(head('<meta name=" robots" content="noindex">')).noindex, false)
  // Only ASCII spaces and commas split the content: a no-break space doesn't.
  assert.equal(readDelistedPage(head('<meta name="robots" content="noindex ">')).noindex, false)
  // A comment ends at --!> too, so what follows it is real.
  assert.equal(readDelistedPage(head(`<!-- x --!>${meta}`)).noindex, true)
  assert.equal(readDelistedPage(head(`<!-- x --!${meta} -->`)).noindex, false)
  // In a script, </script> inside an escaped <!--<script> run doesn't end the script, so the meta after it is script text.
  assert.equal(readDelistedPage(head(`<script><!--<script></script>${meta}--></script>`)).noindex, false)
  assert.equal(readDelistedPage(head(`<script><!-- x --></script>${meta}`)).noindex, true)
  assert.equal(readDelistedPage(head(`<script>a<b</script>${meta}`)).noindex, true)
  // Tree construction sees a character reference decoded: one to a space keeps the head open, so a refresh after it
  // is read; one to a letter ends the head, so a refresh after it isn't.
  assert.deepEqual(readDelistedPage(head(`&#32;<meta http-equiv="refresh" content="0; url=/about">`)).refresh, { delay: 0, url: '/about' })
  assert.equal(readDelistedPage(head(`&#120;<meta http-equiv="refresh" content="0; url=/about">`)).refresh, null)
  assert.equal(readDelistedPage(head(`&#32;${meta}`)).noindex, true)
})

test('delisted mode: only a refresh that navigates at once to another page makes a redirect', () => {
  assert.equal(parseRefresh('url=/about'), null) // no delay: not a refresh at all
  assert.equal(parseRefresh('x; url=/about'), null)
  assert.equal(parseRefresh('0x; url=/about'), null)
  assert.deepEqual(parseRefresh('0; url=/about'), { delay: 0, url: '/about' })
  assert.deepEqual(parseRefresh(' 0 , URL = "/about" '), { delay: 0, url: '/about' })
  assert.deepEqual(parseRefresh("0;url='/a'b"), { delay: 0, url: '/a' })
  assert.deepEqual(parseRefresh('0.5;/about'), { delay: 0, url: '/about' }) // the fraction is read and dropped
  assert.deepEqual(parseRefresh('0'), { delay: 0, url: null })
  assert.deepEqual(parseRefresh('5; url=/about'), { delay: 5, url: '/about' })
  // A `u` that doesn't go on to `url =` is part of the URL: everything from it on is the destination, quotes and all.
  assert.deepEqual(parseRefresh('0; url.html'), { delay: 0, url: 'url.html' })
  assert.deepEqual(parseRefresh('0; URL .html'), { delay: 0, url: 'URL .html' })
  assert.deepEqual(parseRefresh('0; up.html'), { delay: 0, url: 'up.html' })
  assert.deepEqual(parseRefresh("0; u'x'"), { delay: 0, url: "u'x'" })
  assert.deepEqual(parseRefresh("0; 'url.html'"), { delay: 0, url: 'url.html' })
  // So /url.html refreshing to url.html reloads itself: it is a page, not a redirect, and needs its noindex.
  assert.equal(delistedRedirect(parseRefresh('0; url.html'), 'url.html', new Set(['url.html']), 'https://x.com'), false)
  const files = new Set(['old/index.html', 'about/index.html'])
  assert.equal(delistedRedirect({ delay: 0, url: '/about' }, 'old/index.html', files, 'https://x.com'), true)
  assert.equal(delistedRedirect({ delay: 0, url: 'https://y.com/' }, 'old/index.html', files, 'https://x.com'), true)
  assert.equal(delistedRedirect({ delay: 5, url: '/about' }, 'old/index.html', files, 'https://x.com'), false) // shows the page first
  assert.equal(delistedRedirect({ delay: 0, url: null }, 'old/index.html', files, 'https://x.com'), false) // reloads itself
  assert.equal(delistedRedirect({ delay: 0, url: '/old/' }, 'old/index.html', files, 'https://x.com'), false) // itself again
  assert.equal(delistedRedirect({ delay: 0, url: 'https://x.com/old' }, 'old/index.html', files, 'https://x.com'), false)
  assert.equal(delistedRedirect({ delay: 0, url: 'https://[' }, 'old/index.html', files, 'https://x.com'), false)
  assert.equal(delistedRedirect(null, 'old/index.html', files, 'https://x.com'), false)
  const notNoindex = (p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`
  const pageWith = (title, content) => `<head><title>${title}</title><meta http-equiv="refresh" content="${content}"></head>`
  const r = delistedSite({
    'old/index.html': pageWith('Old', 'url=/about'),
    'later/index.html': pageWith('Later', '30; url=/about'),
    'self/index.html': pageWith('Self', '0'),
    'gone/index.html': pageWith('Gone', '0; url=/about'),
    // The first refresh that parses is the one a browser follows.
    'twice/index.html': '<head><title>Twice</title><meta http-equiv="refresh" content="bad"><meta http-equiv="refresh" content="0; url=/about"></head>',
  })
  assert.deepEqual(r.problems, ['/later', '/old', '/self'].map(notNoindex))
  assert.deepEqual(delistedSite({ 'url.html': pageWith('Url', '0; url.html') }).problems, [notNoindex('/url.html')])
})

test('delisted mode checks every page the release publishes: .htm and upper-case extensions too', () => {
  const r = delistedSite({ 'legacy.htm': '<title>Legacy</title><p>old', 'Docs/Guide.HTML': '<title>Guide</title><p>x', 'notes.html.txt': 'not a page' })
  assert.deepEqual(r.problems, ['/Docs/Guide.HTML', '/legacy.htm'].map((p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`))
  assert.deepEqual(delistedSite({ 'legacy.htm': '<title>Legacy</title>', 'robots.txt': 'User-agent: *\nDisallow: /legacy\n' }).problems.filter((p) => p.includes('blocks')), ['/legacy.htm', '/legacy.htm/'].map((p) => blocks(p, 2, 'Disallow: /legacy')))
  assert.match(delistedSite({ 'Sitemap.XML': '<urlset></urlset>' }).problems.join('\n'), /Sitemap\.XML is in the build, but the site is delisted/)
  // Indexed mode keeps its .html filter: a .htm page is not one of its pages.
  assert.equal(site({ 'legacy.htm': '<title>Legacy</title>' }).pages, site().pages)

  // End to end: the CLI reads .htm and upper-case pages in delisted mode.
  const dir = mkdtempSync(path.join(tmpdir(), 'seo-'))
  try {
    for (const [f, body] of Object.entries({ 'index.html': page({ title: 'Home', canonical: null, extra: noindexMeta }), 'legacy.htm': '<title>Legacy</title>', 'A/INDEX.HTM': '<title>A</title>', 'robots.txt': 'User-agent: *\nAllow: /\n' })) {
      mkdirSync(path.dirname(path.join(dir, 'dist', f)), { recursive: true })
      writeFileSync(path.join(dir, 'dist', f), body)
    }
    const r2 = spawnSync(process.execPath, [new URL('./seoCheck.mjs', import.meta.url).pathname], { cwd: dir, env: { PATH: process.env.PATH, SEARCH: 'delisted', DELISTED_SITE_URL: 'https://x.com' }, encoding: 'utf8' })
    assert.equal(r2.status, 1)
    assert.match(r2.stdout, /::error::\/A\/INDEX\.HTM is not noindex/)
    assert.match(r2.stdout, /::error::\/legacy\.htm is not noindex/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delisted mode, end to end: a robots.txt Allow holding a byte that is not valid UTF-8 opens nothing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'seo-'))
  try {
    mkdirSync(path.join(dir, 'dist'))
    writeFileSync(path.join(dir, 'dist', 'index.html'), page({ title: 'Home', canonical: null, extra: noindexMeta }))
    const run = (robots) => {
      writeFileSync(path.join(dir, 'dist', 'robots.txt'), robots)
      return spawnSync(process.execPath, [new URL('./seoCheck.mjs', import.meta.url).pathname], { cwd: dir, env: { PATH: process.env.PATH, SEARCH: 'delisted', DELISTED_SITE_URL: 'https://x.com' }, encoding: 'utf8' })
    }
    // The raw bytes: `Allow: / #` and 0xFF, which no UTF-8 decoder reads as a character.
    const bad = run(Buffer.concat([Buffer.from('User-agent: *\nDisallow: /\nAllow: / #'), Buffer.from([0xff]), Buffer.from('\n')]))
    assert.equal(bad.status, 1)
    assert.match(bad.stdout, /::error::robots\.txt blocks \/ \(line 2, Disallow: \/, in as written reading\)/)
    // The same file with a valid UTF-8 comment passes.
    const good = run(Buffer.from('User-agent: *\nDisallow: /\nAllow: / # é\n'))
    assert.equal(good.status, 0, good.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delisted mode: a byte order mark is not text, and a page named with # or ? still resolves its refresh', () => {
  assert.equal(readDelistedPage('﻿<!doctype html><head><title>T</title><meta name="robots" content="noindex"></head>').noindex, true)
  const files = new Set(['a#b/index.html', 'about/index.html'])
  assert.equal(delistedRedirect({ delay: 0, url: '/a%23b' }, 'a#b/index.html', files, 'https://x.com'), false) // itself
  assert.equal(delistedRedirect({ delay: 0, url: '/about' }, 'a#b/index.html', files, 'https://x.com'), true)
})

test('delisted mode: a page requested with a query string must be crawlable too', () => {
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  const queried = (p, line, rule) => blocks(`${p}?…`, line, rule)
  // `Disallow: /about?` blocks /about?ref=directory, which serves the same page.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?\n'), [queried('/about', 2, 'Disallow: /about?')])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?$\n'), [queried('/about', 2, 'Disallow: /about?$')])
  // `Disallow: /*?` blocks a query on every URL a page is served at; `Allow: /` is shorter, so it doesn't open them.
  const all = ['/', ...URLS[404], ...URLS.about, '/index.html', '/index.html/', ...URLS.old]
  assert.deepEqual(problems('User-agent: *\nDisallow: /*?\nAllow: /\n'), all.map((p) => queried(p, 2, 'Disallow: /*?')))
  // An Allow at least as long that matches every query opens them; one anchored with $ opens only the empty query.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?\nAllow: /about?\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /*?\nAllow: /\nAllow: /*?\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?\nAllow: /about?$\n'), [queried('/about', 2, 'Disallow: /about?')])
  // An Allow that matches only some queries doesn't open them all.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?\nAllow: /about?ref*\n'), [queried('/about', 2, 'Disallow: /about?')])
  // Disallow: / beside Allow: / still passes, queries included.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /\n'), [])
  assert.equal(ruleMatchesSomeQuery('/about?', '/about'), true)
  assert.equal(ruleMatchesSomeQuery('/about?ref=directory', '/about'), true)
  assert.equal(ruleMatchesSomeQuery('/*.pdf$', '/about'), true) // /about?x.pdf
  assert.equal(ruleMatchesSomeQuery('/team?', '/about'), false)
  assert.equal(ruleMatchesSomeQuery('/about$', '/about'), false)
  assert.equal(ruleMatchesSomeQuery('/a*', '/about'), true)
  assert.equal(ruleMatchesSomeQuery('/b*', '/about'), false)
  assert.equal(ruleMatchesEveryQuery('/about', '/about'), true)
  assert.equal(ruleMatchesEveryQuery('/about?', '/about'), true)
  assert.equal(ruleMatchesEveryQuery('/about?$', '/about'), false)
  assert.equal(ruleMatchesEveryQuery('/about?r', '/about'), false)
  // An Allow need only cover the queries the Disallow closes: an identical pair passes, anchored or not.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=directory$\nAllow: /about?ref=directory$\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=directory\nAllow: /about?ref=directory\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref*\nAllow: /about?ref*\n'), [])
  // An identical pair holding a percent-encoding passes too: the Allow ties the Disallow in every form and reading,
  // the decoded one included. A Disallow read decoded with a different Allow still blocks.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=a%20b$\nAllow: /about?ref=a%20b$\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=a%20b\nAllow: /about?ref=a%20b\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=a%20b$\nAllow: /about?ref=a%20B$\n').length > 0, true)
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref=a%20b$\nAllow: /about?ref=a+b$\n').length > 0, true)
  // One that is longer and still covers them passes; one that misses the Disallow's one URL doesn't.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref$\nAllow: /about?re*$\n'), [])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref$\nAllow: /about?ref=$\n'), [queried('/about', 2, 'Disallow: /about?ref$')])
  assert.deepEqual(problems('User-agent: *\nDisallow: /about?ref\nAllow: /about?refs\n'), [queried('/about', 2, 'Disallow: /about?ref')])
  assert.equal(allowCoversQueries('/about?ref=directory$', '/about?ref=directory$', '/about'), true)
  assert.equal(allowCoversQueries('/about?r', '/about?ref*x', '/about'), true) // every URL it closes starts /about?r
  assert.equal(allowCoversQueries('/about?ref*', '/about?', '/about'), false)
  assert.equal(allowCoversQueries('/about?$', '/about?', '/about'), false)
  assert.equal(allowCoversQueries('/abou', '/a*', '/about'), true)
})

test('delisted mode: only an Allow every crawler reads reopens what a Disallow closes', () => {
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  const all = ['/', ...URLS[404], ...URLS.about, '/index.html', '/index.html/', ...URLS.old]
  // `Allow: *` isn't an RFC 9309 path-pattern (it must start with /), so a strict crawler drops it and stays blocked.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: *\n'), all.map((p) => blocks(p, 2, 'Disallow: /')))
  assert.deepEqual(problems('User-agent: *\nDisallow: /about\nAllow: *about\n'), URLS.about.map((p) => blocks(p, 2, 'Disallow: /about')))
  // A parser that can't read `Allow: *` may end its group there, so a valid Allow after it doesn't count either;
  // an empty `Allow:` is valid and ends nothing.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: *\nAllow: /\n'), all.map((p) => blocks(p, 2, 'Disallow: /')))
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow:\nAllow: /\n'), [])
  assert.deepEqual(delistedRobots('User-agent: *\nDisallow: /\nAllow: *\nAllow: /\n').runs.map((r) => r.map((x) => x.raw)), [['Disallow: /'], ['Allow: /']])
  // RFC 9309's whitespace is only space and horizontal tab: a vertical tab or a form feed around `Allow: /` stays in
  // the line for a strict parser, which then can't read it, though Google's trim drops them. So that Allow opens
  // nothing and ends its run, whichever side of the key or value the character is on.
  for (const line of ['Allow: /\v', 'Allow: /\f', 'Allow:\v/', '\fAllow: /', 'Allow\v: /', 'Allow: /\v# comment']) {
    const robots = `User-agent: *\nDisallow: /\n${line}\nAllow: /\n`
    assert.deepEqual(problems(robots), all.map((p) => blocks(p, 2, 'Disallow: /')), JSON.stringify(line))
    assert.deepEqual(delistedRobots(robots).runs.map((r) => r.map((x) => x.raw)), [['Disallow: /'], ['Allow: /']], JSON.stringify(line))
  }
  // RFC 9309's comment allows no control character but a tab, so a vertical tab, a form feed or another control
  // character in an Allow's comment makes the line one a strict parser can't read: it opens nothing and ends its run.
  for (const line of ['Allow: / # comment\v', 'Allow: /# \fcomment', 'Allow: / #\x01', 'Allow: /#\x7f']) {
    const robots = `User-agent: *\nDisallow: /\n${line}\nAllow: /\n`
    assert.deepEqual(problems(robots), all.map((p) => blocks(p, 2, 'Disallow: /')), JSON.stringify(line))
    assert.deepEqual(delistedRobots(robots).runs.map((r) => r.map((x) => x.raw)), [['Disallow: /'], ['Allow: /']], JSON.stringify(line))
  }
  // A byte that isn't valid UTF-8 on an Allow line (U+FFFD once decoded, as the CLI decodes the file) makes it one a
  // strict parser may drop: it opens nothing and ends its run, in its comment or its path.
  for (const bytes of [[...Buffer.from('Allow: / #'), 0xff], [...Buffer.from('Allow: /'), 0xc3], [...Buffer.from('Allow: /'), 0xff, ...Buffer.from(' # x')]]) {
    const robots = Buffer.concat([Buffer.from('User-agent: *\nDisallow: /\n'), Buffer.from(bytes), Buffer.from('\nAllow: /\n')]).toString('utf8')
    assert.deepEqual(problems(robots), all.map((p) => blocks(p, 2, 'Disallow: /')), JSON.stringify(bytes))
  }
  // A comment of printable characters, tabs, spaces and more `#`s is fine, after a path or an empty Allow.
  for (const line of ['Allow: / # open\tit all ## é', 'Allow: /#x', 'Allow: # nothing\nAllow: /']) {
    assert.deepEqual(problems(`User-agent: *\nDisallow: /\n${line}\n`), [], JSON.stringify(line))
  }
  // Spaces and tabs are RFC 9309's own whitespace, so they still trim away.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\n \tAllow:\t/ \t\n'), [])
  // An empty Allow with a vertical tab is no line a strict parser reads either, so a valid Allow after it opens nothing.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow:\v\nAllow: /\n'), all.map((p) => blocks(p, 2, 'Disallow: /')))
  assert.equal(overrides({ field: 'allow', value: '/', end: 0 }), true)
  assert.equal(overrides({ field: 'allow', value: '/*', end: 0 }), true)
  assert.equal(overrides({ field: 'allow', value: '/café', end: 0 }), true)
  for (const value of ['*', '', 'about', '/a b', '/a\tb', '/a\x7f']) assert.equal(overrides({ field: 'allow', value, end: 0 }), false, JSON.stringify(value))
  assert.equal(overrides({ field: 'disallow', value: '/', end: 0 }), false)
  // Google reads only the first 500 KiB: an Allow whose line ends past it opens nothing, one ending on it still counts.
  const head = 'User-agent: *\nDisallow: /\n'
  const tail = '\nAllow: /'
  const pad = (bytes) => `#${'x'.repeat(bytes - 1)}`
  const fits = head + pad(GOOGLE_ROBOTS_LIMIT - head.length - tail.length) + tail
  assert.equal(Buffer.byteLength(fits), GOOGLE_ROBOTS_LIMIT)
  assert.deepEqual(problems(fits), [])
  const over = head + pad(GOOGLE_ROBOTS_LIMIT - head.length - tail.length + 1) + tail
  assert.deepEqual(problems(over), all.map((p) => blocks(p, 2, 'Disallow: /')))
  // Bytes count, not characters, and a byte order mark counts too.
  assert.deepEqual(problems(head + `#${'é'.repeat(Math.ceil((GOOGLE_ROBOTS_LIMIT - head.length - tail.length) / 2))}` + tail), all.map((p) => blocks(p, 2, 'Disallow: /')))
  assert.deepEqual(problems(`\uFEFF${fits}`), all.map((p) => blocks(p, 2, 'Disallow: /')))
  assert.equal(delistedRobots('\uFEFFUser-agent: *\r\nDisallow: /\r\nAllow: /').runs[0][1].end, 3 + 'User-agent: *\r\nDisallow: /\r\n'.length + 'Allow: /'.length)
  // A Disallow past the limit still counts: other crawlers read on.
  assert.deepEqual(problems(`User-agent: *\n${pad(GOOGLE_ROBOTS_LIMIT)}\nDisallow: /about\n`), URLS.about.map((p) => blocks(p, 3, 'Disallow: /about')))
})

test('delisted mode: robots.txt is trimmed of ASCII whitespace only, so a non-breaking space stays in a rule', () => {
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  assert.equal(asciiTrim(' \t/a  \r'), '/a ')
  // Google keeps the trailing U+00A0 (and percent-encodes it), so this Allow opens nothing: every URL is blocked.
  const all = ['/', ...URLS[404], ...URLS.about, '/index.html', '/index.html/', ...URLS.old]
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: / \n'), all.map((p) => blocks(p, 2, 'Disallow: /')))
  // A crawler that trims every space reads `Disallow: /about ` as `Disallow: /about`, and a key with a leading
  // U+00A0 as Disallow.
  assert.deepEqual(problems('User-agent: *\nDisallow: /about \n'), URLS.about.map((p) => blocks(p, 2, 'Disallow: /about ')))
  assert.deepEqual(problems('User-agent: *\nAllow: /\n Disallow: /about\n'), URLS.about.map((p) => blocks(p, 3, ' Disallow: /about')))
})

test('delisted mode: SVG and MathML inside a template are foreign content, and a meta after them counts only once they close', () => {
  const head = (inner) => `<!doctype html><html><head><title>T</title>${inner}</head><body><p>x</p></body></html>`
  const meta = '<meta name="robots" content="noindex">'
  const refresh = '<meta http-equiv="refresh" content="0; url=/about">'
  // In SVG a CDATA section is text, so `</template>` and the meta inside it stay text inside the template.
  for (const [what, tag] of [['noindex', meta], ['refresh', refresh]]) {
    const page = readDelistedPage(head(`<template><svg><![CDATA[></template>${tag}]]></svg></template>`))
    assert.equal(page.noindex, false, what)
    assert.equal(page.refresh, null, what)
    const math = readDelistedPage(head(`<template><math><![CDATA[></template>${tag}]]></math></template>`))
    assert.equal(math.noindex, false, what)
    assert.equal(math.refresh, null, what)
    // Right inside a <foreignObject> after its HTML has closed, the current node is SVG again, so a CDATA section is
    // text there too.
    const fo =readDelistedPage(head(`<template><svg><foreignObject><div></div><![CDATA[></template>${tag}]]></foreignObject></svg></template>`))
    assert.equal(fo.noindex, false, what)
    assert.equal(fo.refresh, null, what)
    // A template's `</template>` while its SVG is still open closes both, which the reader doesn't model: it fails safe.
    const unclosed = readDelistedPage(head(`<template><svg></template>${tag}`))
    assert.equal(unclosed.noindex, false, what)
    assert.equal(unclosed.refresh, null, what)
  }
  // After a closed `<template><svg></svg></template>` the head is still open and the reader knows where it is, so a
  // head meta there counts, noindex and refresh alike; so does one after a template's closed MathML or SVG title.
  assert.equal(readDelistedPage(head(`<template><svg></svg></template>${meta}`)).noindex, true)
  assert.deepEqual(readDelistedPage(head(`<template><svg></svg></template>${refresh}`)).refresh, { delay: 0, url: '/about' })
  assert.equal(readDelistedPage(head(`<template><math><mi>x</mi></math></template>${meta}`)).noindex, true)
  assert.equal(readDelistedPage(head(`<template><svg><title>Icon</title><path d="M0 0"/></svg></template>${meta}`)).noindex, true)
  // HTML inside a template's <foreignObject> is followed too, so a head meta after it counts, noindex and refresh.
  assert.equal(readDelistedPage(head(`<template><svg><foreignObject><div><p>x</p></div></foreignObject></svg></template>${meta}`)).noindex, true)
  assert.deepEqual(readDelistedPage(head(`<template><svg><foreignObject><div></div></foreignObject></svg></template>${refresh}`)).refresh, { delay: 0, url: '/about' })
  assert.deepEqual(delistedSite({ 'team/index.html': head(`<template><svg></svg></template>${meta}`).replace('<title>T</title>', '<title>Team</title>') }).problems, [])
  // A meta before the template's SVG still counts.
  assert.equal(readDelistedPage(head(`${meta}<template><svg></svg></template>`)).noindex, true)
  assert.deepEqual(readDelistedPage(head(`${refresh}<template><svg></svg></template>`)).refresh, { delay: 0, url: '/about' })
  // So a page whose noindex or refresh sits after a template's SVG is checked and named.
  const r = delistedSite({
    'team/index.html': head(`<template><svg><![CDATA[></template>${meta}]]></svg></template>`).replace('<title>T</title>', '<title>Team</title>'),
    'old/index.html': head(`<template><svg><![CDATA[></template>${refresh}]]></svg></template>`).replace('<title>T</title>', '<title>Old</title>'),
  })
  assert.deepEqual(r.problems, ['/old', '/team'].map((p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`))
})

test('delisted mode: a javascript: refresh is ignored, as browsers ignore it, so it makes no redirect', () => {
  const head = (inner) => `<head><title>Old</title>${inner}</head>`
  const meta = (content) => `<meta http-equiv="refresh" content="${content}">`
  assert.equal(refreshActedOn({ delay: 0, url: 'javascript:location="/about"' }), false)
  assert.equal(refreshActedOn({ delay: 0, url: ' JavaScript:void(0)' }), false)
  assert.equal(refreshActedOn({ delay: 0, url: 'https://[' }), false)
  assert.equal(refreshActedOn({ delay: 0, url: '/about' }), true)
  assert.equal(refreshActedOn({ delay: 0, url: null }), true)
  assert.equal(readDelistedPage(head(meta('0; url=javascript:location=%22/about%22'))).refresh, null)
  // The refresh after an ignored one is the one a browser follows.
  assert.deepEqual(readDelistedPage(head(meta('0; url=javascript:void(0)') + meta('0; url=/about'))).refresh, { delay: 0, url: '/about' })
  assert.deepEqual(readDelistedPage(head(meta('0; url=https://[') + meta('0; url=/about'))).refresh, { delay: 0, url: '/about' })
  // Only an http or https destination is a redirect.
  const files = new Set(['old/index.html', 'about/index.html'])
  for (const url of ['javascript:void(0)', 'data:text/html,hi', 'mailto:a@x.com', 'ftp://x.com/about']) {
    assert.equal(delistedRedirect({ delay: 0, url }, 'old/index.html', files, 'https://x.com'), false, url)
  }
  assert.equal(delistedRedirect({ delay: 0, url: 'http://y.com/' }, 'old/index.html', files, 'https://x.com'), true)
  // A page whose only refresh is javascript: is a page, and is named without its noindex.
  const r = delistedSite({ 'old/index.html': head(meta('0; url=javascript:location=%22/about%22')) })
  assert.deepEqual(r.problems, ['/old is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page'])
})

test('delisted mode: every built file is a page of its own, even when two share a URL path', () => {
  const notNoindex = (p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`
  // guide.html and guide.html/index.html are both /guide.html to pagePath, but each is served at a URL of its own.
  const r = delistedSite({
    'guide.html': page({ title: 'Guide', canonical: null }),
    'guide.html/index.html': page({ title: 'Guide index', canonical: null, extra: noindexMeta }),
  })
  assert.deepEqual(r.problems, [notNoindex('/guide.html')])
  assert.equal(r.pages, 5)
  // Only the second marked noindex: the first is still named, by its own URL.
  const r2 = delistedSite({
    'guide.html': page({ title: 'Guide', canonical: null, extra: noindexMeta }),
    'guide.html/index.html': page({ title: 'Guide index', canonical: null }),
  })
  assert.deepEqual(r2.problems, [notNoindex('/guide.html/index.html')])
  // Only 404.html itself is the error page: a 404.html/index.html is a page and needs its noindex.
  assert.deepEqual(delistedSite({ '404.html/index.html': page({ title: 'Not a 404', canonical: null }) }).problems, [notNoindex('/404.html/index.html')])
})

test('delisted mode: a refresh that reloads the page from any URL it is served at, or through a <base>, is no redirect', () => {
  const files = new Set(['index.html', 'old/index.html', 'about/index.html', 'pages/old.html'])
  // From /old, `index.html` is /index.html; from /old/index.html (also served) it is the page itself.
  assert.equal(delistedRedirect({ delay: 0, url: 'index.html' }, 'old/index.html', files, 'https://x.com'), false)
  assert.equal(delistedRedirect({ delay: 0, url: './' }, 'old/index.html', files, 'https://x.com'), false)
  // A relative refresh that leaves the page from every served URL is still a redirect.
  assert.equal(delistedRedirect({ delay: 0, url: '/about' }, 'old/index.html', files, 'https://x.com', ['/']), true)
  assert.equal(delistedRedirect({ delay: 0, url: '../about' }, 'old/index.html', files, 'https://x.com'), true)
  // A <base href> that points the refresh back at the page: from /pages/old.html, pages/old.html is
  // /pages/pages/old.html, but against <base href="/"> it is the page itself.
  assert.equal(delistedRedirect({ delay: 0, url: 'pages/old.html' }, 'pages/old.html', files, 'https://x.com'), true)
  assert.equal(delistedRedirect({ delay: 0, url: 'pages/old.html' }, 'pages/old.html', files, 'https://x.com', ['/']), false)
  assert.equal(delistedRedirect({ delay: 0, url: 'old.html' }, 'pages/old.html', files, 'https://x.com', ['/elsewhere/', '/pages/']), false)
  assert.equal(delistedRedirect({ delay: 0, url: 'pages/old.html' }, 'pages/old.html', files, 'https://x.com', ['https://y.com/']), true) // another host
  // http on the site's own host is the same site.
  assert.equal(delistedRedirect({ delay: 0, url: 'http://x.com/old' }, 'old/index.html', files, 'https://x.com'), false)
  // A base the browser can't parse falls back to the page's URL, which is tried anyway.
  assert.equal(delistedRedirect({ delay: 0, url: '/about' }, 'old/index.html', files, 'https://x.com', ['https://[']), true)
  // The reader records every <base href>, wherever it is.
  assert.deepEqual(readDelistedPage('<head><base href="/x/"><template><base href="/y/"></template></head><body><svg><base href="/z/"></svg>').bases, ['/x/', '/y/', '/z/'])
  // End to end: both pages are named without their noindex.
  const notNoindex = (p) => `${p} is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page`
  const r = delistedSite({
    'old/index.html': '<head><title>Old</title><meta http-equiv="refresh" content="0; url=index.html"></head>',
    'pages/moved.html': '<head><title>Moved</title><base href="/"><meta http-equiv="refresh" content="0; url=pages/moved.html"></head>',
  })
  assert.deepEqual(r.problems, ['/old', '/pages/moved.html'].map(notNoindex))
})

test('delisted mode: a page is crawlable in its percent-encoded form too', () => {
  assert.equal(componentPath('/a+b/index.html'), '/a%2Bb/index.html')
  assert.deepEqual(requestForms('/a+b'), [{ shown: '/a+b', url: '/a+b' }, { shown: '/a%2Bb', url: '/a%2Bb' }])
  assert.deepEqual(requestForms('/about'), [{ shown: '/about', url: '/about' }])
  assert.equal(decodedRulePath('/a%2Bb*$'), '/a+b*$')
  assert.equal(decodedRulePath('/caf%C3%A9'), '/café')
  const plus = { 'a+b/index.html': page({ title: 'A plus B', canonical: null, extra: noindexMeta }) }
  const problems = (robots) => delistedSite({ 'robots.txt': robots, ...plus }).problems
  const urls = ['/a+b', '/a+b/index.html', '/a+b/', '/a+b/index.html/']
  const encoded = (p) => p.replace('+', '%2B')
  // `Disallow: /a%2Bb` blocks the encoded URL a crawler may revisit, bare and with a query.
  assert.deepEqual(problems('User-agent: *\nDisallow: /a%2Bb\n'), urls.flatMap((p) => [blocks(p, 2, 'Disallow: /a%2Bb', 'decoded'), blocks(encoded(p), 2, 'Disallow: /a%2Bb')]))
  assert.deepEqual(problems('User-agent: *\nDisallow: /a%2Bb?\n'), [blocks('/a+b?…', 2, 'Disallow: /a%2Bb?', 'decoded'), blocks('/a%2Bb?…', 2, 'Disallow: /a%2Bb?')])
  // An Allow of the plain form doesn't reopen the encoded one.
  assert.deepEqual(problems('User-agent: *\nDisallow: /a%2Bb\nAllow: /a+b\n').length, urls.length * 2)
  // A wildcard aimed at the escape: of the bare URLs, only the encoded forms match it (any query can, too).
  assert.deepEqual(problems('User-agent: *\nDisallow: /*2B\n').filter((p) => !p.includes('?…')), urls.map((p) => blocks(encoded(p), 2, 'Disallow: /*2B')))
  // The plain rule blocks both forms; an open robots.txt passes.
  assert.equal(problems('User-agent: *\nDisallow: /a+b\n').length, urls.length)
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /\n'), [])
  assert.deepEqual(problems('User-agent: *\nAllow: /\n'), [])
})
