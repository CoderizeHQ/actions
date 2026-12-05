import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readFileSync } from 'node:fs'

import { blockedPaths, decidingRule, ruleMatches } from './lib/robots.mjs'
import { checkBuild, modeFrom, parsePage, parseRobots, parseSitemap, startTags } from './seoCheck.mjs'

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
  assert.match(problems({ 'robots.txt': 'User-agent: *\nDisallow: /\n' }), /robots\.txt blocks \/ for User-agent: \* \(Disallow: \/\), but the site is delisted/)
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

test('robots.txt rules: * and $ patterns, the longest match wins, an allow wins a tie, empty rules match nothing', () => {
  assert.ok(ruleMatches('/', '/about'))
  assert.ok(ruleMatches('/*', '/'))
  assert.ok(ruleMatches('/*.pdf$', '/files/a.pdf'))
  assert.ok(!ruleMatches('/*.pdf$', '/files/a.pdf.html'))
  assert.ok(ruleMatches('/a.b', '/a.b/c') && !ruleMatches('/a.b', '/axb'))
  const rules = (text) => text.split('\n').map((l) => ({ field: l.split(':')[0].toLowerCase(), value: l.split(':')[1].trim() }))
  assert.equal(decidingRule(rules('Disallow: /\nAllow: /'), '/about').field, 'allow')
  assert.equal(decidingRule(rules('Allow: /\nDisallow: /'), '/about').field, 'allow')
  assert.equal(decidingRule(rules('Allow: /\nDisallow: /*'), '/about').field, 'disallow') // /* is longer than /
  assert.equal(decidingRule(rules('Disallow: /\nAllow: /about'), '/about').field, 'allow')
  assert.equal(decidingRule(rules('Disallow: /\nAllow: /about'), '/contact').field, 'disallow')
  assert.equal(decidingRule(rules('Disallow:'), '/about'), null)
  // Every group counts, and the groups naming one agent are merged.
  const text = 'User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /private\n\nUser-agent: googlebot\nDisallow: /team$'
  assert.deepEqual(blockedPaths(text, ['/', '/private/a', '/team', '/team/a']), [
    { agent: 'googlebot', path: '/private/a', rule: 'Disallow: /private' },
    { agent: 'googlebot', path: '/team', rule: 'Disallow: /team$' },
  ])
})

test('delisted mode: robots.txt is judged by the rules crawlers follow, not by a Disallow: / line', () => {
  const problems = (robots) => delistedSite({ 'robots.txt': robots }).problems
  // Allow: / outranks Disallow: / (same length, the allow wins), so every page is crawlable.
  assert.deepEqual(problems('User-agent: *\nDisallow: /\nAllow: /\n'), [])
  // Disallow: /* blocks every page, though it isn't the literal Disallow: /.
  assert.deepEqual(problems('User-agent: *\nDisallow: /*\n'), [
    'robots.txt blocks / for User-agent: * (Disallow: /*), but the site is delisted: crawlers must reach each page to see its noindex and drop it',
    'robots.txt blocks /about for User-agent: * (Disallow: /*), but the site is delisted: crawlers must reach each page to see its noindex and drop it',
  ])
  // One page closed to one crawler is enough to fail, and the page is named.
  assert.deepEqual(problems('User-agent: *\nAllow: /\n\nUser-agent: Bingbot\nDisallow: /about\n'), [
    'robots.txt blocks /about for User-agent: bingbot (Disallow: /about), but the site is delisted: crawlers must reach each page to see its noindex and drop it',
  ])
  // An error page may be closed; a crawler never needs it.
  assert.deepEqual(problems('User-agent: *\nDisallow: /404.html\n'), [])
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

test('a noindex directive counts only from a real robots or googlebot meta element', () => {
  const fake = '<meta name="robots" content="noindex">'
  const r = delistedSite({
    'about/index.html': page({ title: 'About', canonical: null, extra: `<div data-example='${fake}'></div>` }),
    'contact/index.html': page({ title: 'Contact', canonical: null, extra: `<div title="&lt;x&gt;" data-a="${fake.replaceAll('"', "'")}"></div>` }),
    'team/index.html': page({ title: 'Team', canonical: null, extra: `<textarea>${fake}</textarea><script>let m = '${fake}'</script><!-- ${fake} -->` }),
  })
  assert.deepEqual(r.problems, [
    '/about is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page',
    '/contact is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page',
    '/team is not noindex; a delisted site needs <meta name="robots" content="noindex"> on every page',
  ])
  // Real elements still count, however they are written.
  for (const tag of ["<META NAME=robots CONTENT='noindex'>", '<meta content="nofollow, noindex" name="googlebot" />', '<meta\nname="robots"\ncontent="none">']) {
    assert.equal(parsePage(`<head>${tag}</head>`).noindex, true, tag)
  }
  // A canonical or a link inside an attribute value isn't one either.
  const p = parsePage(`<div data-x='<link rel="canonical" href="https://y.com/"><a href="/b/">'><a href="/a">a</a></div>`)
  assert.deepEqual(p.canonicals, [])
  assert.deepEqual(p.links, ['/a'])
})

test('startTags reads attributes the way a browser does', () => {
  const tags = [...startTags('<!doctype html><a href=/x/ title="a > b" data-q=\'"\' HREF="/dup">t</a><br/><img src="i.png"/><title>A <b> &amp; B</title><p>')]
  assert.deepEqual(tags.map((t) => t.name), ['a', 'br', 'img', 'title', 'p'])
  assert.deepEqual(tags[0].attrs, { href: '/x/', title: 'a > b', 'data-q': '"' }) // the first href wins
  assert.equal(tags[2].attrs.src, 'i.png')
  assert.equal(tags[3].text, 'A <b> &amp; B')
  assert.equal(parsePage('<title>A <b> &amp; B</title>').title, 'A <b> & B')
})

test('site-checks passes SITE_URL through ci-site to the SEO check, beside SITE_SEARCH', () => {
  const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')
  const siteChecks = workflow('site-checks.yml')
  const ciJob = siteChecks.slice(siteChecks.indexOf('\n  ci:\n'), siteChecks.indexOf('\n  axe:\n'))
  assert.match(ciJob, /\n {4}with:\n {6}search: \$\{\{ vars\.SITE_SEARCH \}\}\n {6}site-url: \$\{\{ vars\.SITE_URL \}\}\n/)
  const ciSite = workflow('ci-site.yml')
  assert.match(ciSite, /\n {6}site-url:\n {8}description: [^\n]+\n {8}type: string\n {8}default: ''\n/)
  const seoStep = ciSite.slice(ciSite.indexOf('- name: SEO check'))
  assert.match(seoStep, /\n {10}SEARCH: \$\{\{ inputs\.search \}\}\n {10}SITE_URL: \$\{\{ inputs\.site-url \}\}\n/)
  assert.match(seoStep, /run: node actions\/scripts\/seoCheck\.mjs\n/)
})
