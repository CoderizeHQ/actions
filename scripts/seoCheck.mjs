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
// must still reach every page to see its noindex and drop it.
// - robots.txt exists, names no sitemap, and lets every crawler fetch every URL the live router answers from a built
//   page (servedUrls: trailing-slash forms included), each with any query string too and with its segments
//   percent-encoded too (`/a%2Bb` for /a+b), redirect and error pages too.
//   Crawlers read robots.txt in different ways, so scripts/lib/robots.mjs passes a URL only when no reading blocks
//   it: a Disallow that matches
//   must be outranked by an Allow in its own run of rules (at least as long, an Allow winning a tie) in every way
//   crawlers compare paths. So `Disallow: /` beside `Allow: /` passes, and `Disallow: /*`, or `Disallow: /café` over
//   a built /café page, fails.
// - the build has no sitemap*.xml, in any case;
// - every page the release publishes (lib/build.mjs isPage: .html or .htm, any case) except redirect and error pages
//   has an active robots or googlebot meta element with noindex, in its head or body, as a browser builds the page
//   (readDelistedPage, after the WHATWG tokenizer and tree construction rules): not inside an attribute value, a
//   comment, a script, a <template> (`<template/>` included) or a <noscript>, not a tag cut off by the end of the page,
//   not inside a <select> (one after the select closes counts: its `</select>`, or an <input> that closes it first),
//   not after markup the reader doesn't model (a start tag in a MathML <annotation-xml>, one in an integration point it
//   doesn't follow there, an end tag that closes foreign content or an integration point's HTML another way; a table
//   or select there that closes as it opened is followed, and so are the end tags HTML implies there, an <option>'s at
//   `</select>` or a cell's at `</table>`), and not in a body a <frameset> throws away (one HTML ignores, after a
//   <body> tag, a <template>, decoded text or an element such as <img>, in the body or an integration point, doesn't).
//   A meta right after `</head>` (and whitespace, `&#32;` included) is the head's, as HTML puts it there. Each
//   page without one is named.
//   Every built file is checked on its own, even when two share a URL path (guide.html, guide.html/index.html), and
//   only 404.html and 500.html themselves are error pages.
//   A page is a redirect only when its head's first meta refresh a browser acts on navigates at once to another http
//   or https URL from every URL the page is served at and against any <base href> it has (delistedRedirect: a
//   javascript: refresh is ignored, as browsers ignore it);
// - the host comes from the site's https origin, which delisted mode requires since there is no sitemap to take it
//   from: a canonical is optional, and one that is there must be on that host like any other, and absolute links to
//   that host are checked for trailing slashes. Titles are checked as usual.
// Where the delisted reader can't be sure (a named character reference it doesn't know, a robots.txt form only some
// crawlers accept), it fails the page rather than pass it.
// Delisted mode reads pages with its own reader (readDelistedPage); indexed and noindex modes keep parsePage, so they
// judge every page exactly as before. site-checks.yml (the `sites` ruleset) asks for delisted mode only when the site
// repo's SITE_SEARCH Actions variable is exactly `delisted`, and only then passes the repo's SITE_URL variable, which
// reaches this script as DELISTED_SITE_URL (siteUrlFor); only platform's tofu sets either, and a PR can't change them.
// SITE_SEARCH unset, or any other value, means indexed, so every other site repo is checked as indexed.

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { blockedPaths, crawlPath, delistedRobots, notClosedToEveryCrawler } from './lib/robots.mjs'

import { isPage } from './lib/build.mjs'
import { walkBuild } from './lib/files.mjs'
import { runIfMain, summary } from './lib/report.mjs'

const ERROR_PAGES = new Set(['/404.html', '/500.html'])
// The objects the live router answers errors with. Delisted mode exempts these files, not whatever else is served at
// their paths (a 404.html/index.html is a page).
const ERROR_FILES = new Set(['404.html', '500.html'])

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

/**
 * The site origin the check compares canonicals and links with. Delisted mode takes it from DELISTED_SITE_URL, which
 * ci-site fills from its `site-url` input (site-checks.yml: the repo's SITE_URL variable, only when SITE_SEARCH is
 * delisted), and from nothing else; indexed and noindex modes never see it and read SITE_URL as they always have
 * (ci-site doesn't set it), so a SITE_URL variable on a repo that isn't delisted changes nothing.
 * @param {string} mode @param {{ SITE_URL?: string, DELISTED_SITE_URL?: string }} env
 */
export function siteUrlFor(mode, env = {}) {
  return (mode === 'delisted' ? env.DELISTED_SITE_URL : env.SITE_URL) || undefined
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

function attributes(tag) {
  const attrs = {}
  for (const m of tag.matchAll(/([^\s=/<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4])
  }
  return attrs
}

/**
 * The SEO-relevant parts of one page. Scripts, styles and comments go first, so a tag inside them isn't read. Indexed
 * and noindex modes read pages this way; delisted mode reads them with readDelistedPage below.
 * @param {string} html
 */
export function parsePage(html) {
  const markup = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
  const titles = [...markup.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi)].map((m) => decodeEntities(m[1]).replace(/\s+/g, ' ').trim())
  const canonicals = []
  for (const [tag] of markup.matchAll(/<link\b[^>]*>/gi)) {
    const a = attributes(tag)
    if ((a.rel ?? '').toLowerCase().split(/\s+/).includes('canonical')) canonicals.push(a.href ?? '')
  }
  let noindex = false
  let redirect = false
  for (const [tag] of markup.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(tag)
    if (/^(robots|googlebot)$/i.test(a.name ?? '') && /(^|[\s,])(noindex|none)($|[\s,])/i.test(a.content ?? '')) noindex = true
    if ((a['http-equiv'] ?? '').toLowerCase() === 'refresh' && /url\s*=/i.test(a.content ?? '')) redirect = true
  }
  const links = [...markup.matchAll(/<a\b[^>]*>/gi)].map(([tag]) => attributes(tag).href).filter((h) => h !== undefined)
  return { title: titles[0] ?? '', canonicals, noindex, redirect, links }
}

// Delisted mode reads pages with its own reader, after the WHATWG HTML parsing rules as far as it needs them: the
// tokenizer (htmlTokens) and the part of tree construction that decides which elements a page's head really holds
// (readDelistedPage). Where it can't be sure an element is in the head, it isn't counted, so a page it misreads fails
// the check rather than passing it.

// Elements whose content the tokenizer reads as text, never tags, in HTML content: RCDATA (title, textarea: character
// references decoded) and raw text (style, xmp, iframe, noembed, noframes, and noscript, which is raw text to a
// browser running scripts, as Google's renderer does). script has its own escape states; plaintext runs to the end.
const RCDATA = new Set(['title', 'textarea'])
const RAWTEXT = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'])

const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\f'
const isAlpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')

// Named character references delisted mode decodes. A browser knows over 2,000; one missing here is left as written,
// which can only make a value look less like `noindex`, never more, and makes the page fail rather than pass.
const NAMED = { amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", nbsp: ' ', comma: ',', Tab: '\t', NewLine: '\n', sol: '/', colon: ':', semi: ';', equals: '=', period: '.', num: '#', excl: '!', percnt: '%', lowbar: '_', commat: '@', hyphen: '‐', dash: '‐' }

/**
 * Character references decoded as HTML does: numeric ones (`&#110;`, `&#x6E;`, with or without the `;`; 0, a surrogate
 * or a value past U+10FFFF is U+FFFD) and the named ones above when they end in `;`.
 * @param {string} value
 */
export function decodeReferences(value) {
  return value.replace(/&(?:#([xX][0-9A-Fa-f]+|[0-9]+);?|([A-Za-z][A-Za-z0-9]*);)/g, (m, num, name) => {
    if (name !== undefined) return Object.hasOwn(NAMED, name) ? NAMED[name] : m
    const code = /^[xX]/.test(num) ? parseInt(num.slice(1), 16) : parseInt(num, 10)
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code)
  })
}

/** Where a `</name` end tag that closes a raw-text or RCDATA element starts at or after i, or the end of the page. */
function rawEnd(html, i, name) {
  const re = new RegExp(`</${name}(?=[\\t\\n\\f />])`, 'ig')
  re.lastIndex = i
  const m = re.exec(html)
  return m ? m.index : html.length
}

/** Whether `</script` + a space, `/` or `>` starts at i (an end tag that closes the script). */
const scriptCloses = (html, i) => /^<\/script[\t\n\f />]/i.test(html.slice(i, i + 9))

/**
 * Where a script element's content ends (the `</script` that closes it), after HTML's script data states: inside
 * `<!--` a `<script` opens a double-escaped run, where `</script>` doesn't close the element until `</script` ends the
 * run, and `-->` returns to plain script data.
 */
function scriptEnd(html, i) {
  const n = html.length
  let state = 'data'
  while (i < n) {
    const c = html[i]
    if (state === 'data') {
      if (c === '<' && scriptCloses(html, i)) return i
      if (html.startsWith('<!--', i)) {
        state = 'escapedDashDash'
        i += 4
        continue
      }
    } else if (state === 'escaped' || state === 'escapedDash' || state === 'escapedDashDash') {
      if (c === '-') state = state === 'escaped' ? 'escapedDash' : 'escapedDashDash'
      else if (c === '>' && state === 'escapedDashDash') state = 'data'
      else if (c === '<') {
        if (scriptCloses(html, i)) return i
        const m = /^<([A-Za-z]+)/.exec(html.slice(i, i + 40))
        state = 'escaped'
        if (m) {
          // The letters are consumed either way; a `<script` followed by a space, / or > starts a double-escaped run.
          const after = html[i + 1 + m[1].length]
          if (m[1].toLowerCase() === 'script' && (isSpace(after) || after === '/' || after === '>')) state = 'double'
          i += 1 + m[1].length
          continue
        }
      } else state = 'escaped'
    } else {
      // double, doubleDash, doubleDashDash
      if (c === '-') state = state === 'double' ? 'doubleDash' : 'doubleDashDash'
      else if (c === '>' && state === 'doubleDashDash') state = 'data'
      else if (c === '<') {
        const m = /^<\/([A-Za-z]+)/.exec(html.slice(i, i + 40))
        state = 'double'
        if (m) {
          const after = html[i + 2 + m[1].length]
          if (m[1].toLowerCase() === 'script' && (isSpace(after) || after === '/' || after === '>')) state = 'escaped'
          i += 2 + m[1].length
          continue
        }
      } else state = 'double'
    }
    i++
  }
  return n
}

/**
 * The tokens of an HTML page, in order, after the WHATWG tokenizer: { type: 'start', name, attrs, selfClosing, text? }
 * (names lower-cased; attribute values with character references decoded; the first of a repeated attribute kept; the
 * content of a raw-text, RCDATA, script or plaintext element as `text`, an RCDATA one decoded), { type: 'end', name }
 * and { type: 'text', data, cdata? } (as written; cdata: true for a CDATA section's, where references aren't decoded).
 * Comments (to `-->` or `--!>`; `<!-->` and `<!--->` are empty), doctypes, processing instructions and bogus comments are dropped. A tag cut off by the end of the page is dropped too, as a
 * browser drops it. A quoted attribute value is never markup. The reader knows where the tokenizer is: `foreign()`
 * says whether the current node is an SVG or MathML element, where a CDATA section is text; `htmlRules()` says whether
 * the next start tag is read by HTML's rules, where a raw-text or RCDATA element's content is text (by default, when
 * not in foreign content; inside an SVG <foreignObject> or a MathML text integration point, too).
 * @param {string} input
 * @param {{ foreign?: () => boolean, htmlRules?: () => boolean }} [options]
 */
export function* htmlTokens(input, { foreign = () => false, htmlRules = () => !foreign() } = {}) {
  const html = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') // a decoder drops the BOM; CRs become LFs
  const n = html.length
  let i = 0
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0 || lt > i) yield { type: 'text', data: html.slice(i, lt < 0 ? n : lt) }
    if (lt < 0) return
    const next = html[lt + 1] ?? ''
    if (html.startsWith('<!--', lt)) {
      const empty = /^<!---?>/.exec(html.slice(lt, lt + 6))
      if (empty) {
        i = lt + empty[0].length
        continue
      }
      const ends = [html.indexOf('-->', lt + 4), html.indexOf('--!>', lt + 4)].filter((x) => x >= 0)
      const at = ends.length ? Math.min(...ends) : -1
      i = at < 0 ? n : at + (html.startsWith('-->', at) ? 3 : 4)
      continue
    }
    if (next === '!' && html.startsWith('[CDATA[', lt + 2) && foreign()) {
      const at = html.indexOf(']]>', lt + 9)
      yield { type: 'text', data: html.slice(lt + 9, at < 0 ? n : at), cdata: true }
      i = at < 0 ? n : at + 3
      continue
    }
    if (next === '!' || next === '?' || (next === '/' && !isAlpha(html[lt + 2] ?? '') && html[lt + 2] !== '>')) {
      // A doctype, a bogus comment, or `</` followed by neither a letter nor >: up to the next >.
      const at = html.indexOf('>', lt + 1)
      i = at < 0 ? n : at + 1
      continue
    }
    if (next === '/' && html[lt + 2] === '>') {
      i = lt + 3 // `</>` is dropped
      continue
    }
    const end = next === '/'
    if (!end && !isAlpha(next)) {
      yield { type: 'text', data: '<' }
      i = lt + 1
      continue
    }
    let j = lt + (end ? 2 : 1)
    const nameStart = j
    while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++
    const name = html.slice(nameStart, j).toLowerCase()
    const attrs = {}
    let selfClosing = false
    let closed = false
    while (j < n) {
      const c = html[j]
      if (isSpace(c)) {
        j++
        continue
      }
      if (c === '>') {
        closed = true
        j++
        break
      }
      if (c === '/') {
        j++
        if (html[j] === '>') {
          selfClosing = true
          closed = true
          j++
          break
        }
        continue
      }
      const a = j
      j++ // a name is at least one character, even = or a quote
      while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++
      const attr = html.slice(a, j).toLowerCase()
      while (j < n && isSpace(html[j])) j++
      let value = ''
      if (html[j] === '=') {
        j++
        while (j < n && isSpace(html[j])) j++
        const q = html[j]
        if (q === '"' || q === "'") {
          const close = html.indexOf(q, j + 1)
          if (close < 0) {
            j = n
            break
          }
          value = html.slice(j + 1, close)
          j = close + 1
        } else {
          const v = j
          while (j < n && !isSpace(html[j]) && html[j] !== '>') j++
          value = html.slice(v, j)
        }
      }
      if (!Object.hasOwn(attrs, attr)) attrs[attr] = decodeReferences(value)
    }
    if (!closed) return // the end of the page inside a tag: the tag is dropped
    i = j
    if (end) {
      yield { type: 'end', name }
      continue
    }
    const tag = { type: 'start', name, attrs, selfClosing }
    if (htmlRules()) {
      let stop = null
      if (name === 'script') stop = scriptEnd(html, i)
      else if (name === 'plaintext') stop = n
      else if (RCDATA.has(name) || RAWTEXT.has(name)) stop = rawEnd(html, i, name)
      if (stop !== null) {
        tag.text = RCDATA.has(name) ? decodeReferences(html.slice(i, stop)) : html.slice(i, stop)
        i = stop
      }
    }
    yield tag
  }
}

// What a page's head may hold ("in head" insertion mode): any other start tag, `</head>`, `</body>`, `</html>`,
// `</br>`, or text that isn't whitespace ends it. html and head start tags are ignored there.
const HEAD_ELEMENTS = new Set(['html', 'head', 'base', 'basefont', 'bgsound', 'link', 'meta', 'title', 'noscript', 'noframes', 'style', 'script', 'template'])

// HTML start tags that break out of SVG or MathML content (tree construction, "in foreign content").
const BREAKOUT = new Set('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var'.split(' '))

// SVG and MathML elements whose content follows HTML rules again (HTML and MathML text integration points), by
// lower-case name whatever their namespace, so a MathML <title> counts too (more of them only fails more pages).
const INTEGRATION_POINTS = new Set(['foreignobject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext'])

// SVG's HTML integration points. Every start tag inside one is read by HTML's rules and makes an HTML element there, so
// the reader follows them as HTML (an SVG <title> or <desc> only in SVG: a MathML <title> is no integration point).
const SVG_HTML_POINTS = new Set(['foreignobject', 'desc', 'title'])

// MathML's text integration points. Every start tag inside one but <mglyph> and <malignmark> is read by HTML's rules,
// so the reader follows those as HTML too (and stops trusting markup at an <mglyph> or a <malignmark> there).
const MATH_TEXT_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])

// Start tags that close an open <select> in the body (an `<input>` may end it before its `</select>`); a <select>
// there is then ignored.
const SELECT_CLOSERS = new Set(['input', 'keygen', 'textarea', 'select'])

// Start tags the body's rules answer by setting the frameset-ok flag to "not ok", after which a <frameset> is ignored
// and the body stays (an `<input type=hidden>` doesn't; a <template> does, in the head too). Only these, a <body> start tag and text are counted, so a
// flag the reader misses only keeps it treating a later <frameset> as throwing the body away.
const FRAMESET_NOT_OK = new Set('applet area body br button dd dt embed hr iframe image img input keygen li listing marquee object pre select table template textarea wbr xmp'.split(' '))

// HTML start tags that leave no open element (void elements, and col and frame, which the body ignores).
const VOID = new Set('area base basefont bgsound br col embed frame hr image img input keygen link meta param source track wbr'.split(' '))

// Start tags inside an integration point the reader doesn't follow: table parts outside a table it follows there (they
// switch the insertion mode), inert content (template), or the html, head or body elements (frameset can throw the
// body away). An <svg> or <math> there starts foreign content again, which the reader follows, and so is a <table> or
// a <select> (see TABLE_CONTEXT and SELECT_CONTEXT).
const UNMODELED_IN_POINT = new Set('body caption col colgroup frameset head html tbody td template tfoot th thead tr'.split(' '))

// A <table> inside an integration point is followed while it holds only its own structure: right inside a table,
// tbody, thead, tfoot, tr or colgroup there (HTML's in-table modes) a start tag must be one of TABLE_PARTS and text must
// be whitespace. Anything else there is foster-parented or closes something implicitly, which the reader doesn't
// model. Inside a cell or a caption HTML is followed as anywhere in the integration point.
const TABLE_CONTEXT = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup'])
const TABLE_PARTS = new Set('caption col colgroup tbody td tfoot th thead tr'.split(' '))

// A <select> inside an integration point is followed while it holds only <option>s and <optgroup>s (and text).
const SELECT_CONTEXT = new Set(['select', 'optgroup', 'option'])

const TABLE_SECTIONS = new Set(['tbody', 'thead', 'tfoot'])

// The elements HTML's "generate implied end tags" closes: an end tag (or a start tag) that closes an element below
// them closes these on the way.
const IMPLIED_END = new Set('dd dt li optgroup option p rb rp rt rtc'.split(' '))

// The elements a <li>, <dd> or <dt> start tag looks past for an open one to close (HTML's in-body rules stop at any
// other special element; they also look past ordinary elements like <span>, which the reader doesn't, so it then keeps
// the open one, as if nothing closed: it only ever keeps open what a browser may have closed, never the other way).
const LIST_ITEM_PASS = new Set('address div p option optgroup rb rp rt rtc'.split(' '))

// Start tags that close a <p> in button scope first. <table> is left out (it doesn't in quirks mode), and so is <form>
// (ignored while a form is open).
const P_CLOSERS = new Set('address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer header hgroup main menu nav ol p search section summary ul h1 h2 h3 h4 h5 h6 pre listing hr xmp plaintext li dd dt'.split(' '))
const HEADINGS = new Set('h1 h2 h3 h4 h5 h6'.split(' '))

// End tags whose in-body rule generates implied end tags and then pops up to the element ("If the stack doesn't have
// the element in scope, ignore; otherwise generate implied end tags, pop until it is popped"), headings aside.
const BLOCK_END = new Set('address article aside blockquote button center details dialog dir div dl fieldset figcaption figure footer header hgroup listing main menu nav ol pre search section summary ul li dd dt p'.split(' '))

// Formatting elements: one an end tag pops is reopened by HTML later (its list of active formatting elements), so the
// reader never closes one on the way.
const FORMATTING = new Set('a b big code em font i nobr s small strike strong tt u'.split(' '))

// HTML elements no end tag closes on the way in the reader: scope boundaries (`</div>` past one is ignored), list,
// table and select structure (other insertion modes), and templates.
const SCOPE_STOP = new Set('applet button caption colgroup html marquee object ol select table tbody td template tfoot th thead tr ul'.split(' '))

// An element an end tag whose rule pops "until the element is popped" closes on the way, outside a cell.
const ordinary = (n) => !SCOPE_STOP.has(n) && !FORMATTING.has(n) && !HEADINGS.has(n)
// In a cell or a caption: closing it clears its formatting elements (a marker), and a heading there closes with it.
const inCell = (n) => !SCOPE_STOP.has(n)
const set = (names) => (n) => names.includes(n)
const cellOr = (names) => (n) => inCell(n) || names.includes(n)

// What each end tag closes on the way to its element, in an integration point's HTML: options at `</select>`, an
// option at `</optgroup>`, what an open cell holds and the cells, rows and sections at `</table>`, a <p> or a <span> at
// `</div>`, and so on. A heading closes only through IMPLIED_END elements.
const CLOSES_THROUGH = new Map([
  ['select', set(['option', 'optgroup'])],
  ['optgroup', set(['option'])],
  ['table', cellOr(['caption', 'colgroup', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th'])],
  ...[...TABLE_SECTIONS].map((x) => [x, cellOr(['tr', 'td', 'th'])]),
  ['tr', cellOr(['td', 'th'])],
  ...['td', 'th', 'caption'].map((x) => [x, inCell]),
  ...[...BLOCK_END].map((x) => [x, ordinary]),
  ...[...HEADINGS].map((x) => [x, (n) => IMPLIED_END.has(n)]),
])

// The element a table part goes in (HTML's table modes), which the reader finds or implies.
const TABLE_PARENT = { td: ['tr'], th: ['tr'], tr: [...TABLE_SECTIONS], tbody: ['table'], thead: ['table'], tfoot: ['table'], caption: ['table'], colgroup: ['table'], col: ['colgroup'] }

// What stays in the head after `</head>` ("after head" insertion mode): these start tags put their element in the head
// (html and head start tags are ignored there), and so does whitespace. Anything else, a <noscript> included, starts
// the body, and so does `</body>`, `</html>` or `</br>`.
const AFTER_HEAD_ELEMENTS = new Set(['html', 'head', 'base', 'basefont', 'bgsound', 'link', 'meta', 'noframes', 'script', 'style', 'template', 'title'])

// Text that isn't whitespace: in the head it starts the body (a NUL too).
const SOLID = /[^\t\n\f\r ]/
// Text that sets frameset-ok to not ok, once its character references are decoded: the same, but for NUL, which the
// body ignores and foreign content replaces without touching the flag.
const SOLID_FOR_FRAMESET = /[^\t\n\f\r \0]/

const ASCII_SPACE = /[\t\n\f\r ]/

/**
 * A meta refresh's content parsed as HTML's shared declarative refresh steps do: { delay, url } (url null when it
 * reloads the page itself), or null when the content is not a valid refresh (`url=/about` with no delay is not one).
 * @param {string} content
 */
export function parseRefresh(content) {
  let i = 0
  const n = content.length
  const skip = () => {
    while (i < n && ASCII_SPACE.test(content[i])) i++
  }
  skip()
  const digits = /^[0-9]*/.exec(content.slice(i))[0]
  if (!digits && content[i] !== '.') return null
  const delay = digits ? Number(digits) : 0
  i += digits.length
  i += /^[0-9.]*/.exec(content.slice(i))[0].length
  if (i < n) {
    if (!(content[i] === ';' || content[i] === ',' || ASCII_SPACE.test(content[i]))) return null
    skip()
    if (content[i] === ';' || content[i] === ',') i++
    skip()
  }
  if (i >= n) return { delay, url: null }
  // "skip URL": an optional `url =`, matched letter by letter. A miss on the `u` goes on to "skip quotes" where it
  // stands; a miss after it jumps straight to "parse" with everything from the `u` on, quotes and all, so
  // `0; url.html` refreshes to url.html, not .html.
  const start = i
  if ((content[i] ?? '').toLowerCase() === 'u') {
    for (const letter of 'url') {
      if ((content[i] ?? '').toLowerCase() !== letter) return { delay, url: content.slice(start) }
      i++
    }
    skip()
    if (content[i] !== '=') return { delay, url: content.slice(start) }
    i++
    skip()
  }
  let quote = ''
  if (content[i] === '"' || content[i] === "'") quote = content[i++]
  let url = content.slice(i)
  if (quote && url.includes(quote)) url = url.slice(0, url.indexOf(quote))
  return { delay, url }
}

/**
 * Whether a browser acts on a parsed refresh at all. HTML's shared declarative refresh steps return without
 * scheduling anything when the URL fails to parse or its scheme is javascript:, and the next refresh meta is then
 * still free to schedule one. (A failure doesn't depend on the page's own URL, so any base will do.)
 * @param {{ delay: number, url: string | null }} refresh
 */
export function refreshActedOn(refresh) {
  if (refresh.url === null) return true
  try {
    return new URL(refresh.url, 'https://site.invalid/').protocol !== 'javascript:'
  } catch {
    return false
  }
}

/**
 * The SEO-relevant parts of one page in delisted mode, read from the elements a browser would really build
 * (htmlTokens). `noindex` and `refresh` come only from active meta elements: never inside a <template> (inert, even
 * written `<template/>`: HTML ignores the slash), a <noscript>, another raw-text element or a <select>, and never
 * after markup the reader doesn't model (see unsure). SVG and MathML are followed element by element, and so is HTML
 * inside an SVG <foreignObject>, <title> or <desc> or a MathML <mi>, <mo>, <mn>, <ms> or <mtext>, with any SVG or
 * MathML nested in it, and a table or select there that holds only its own parts (with the end tags HTML implies
 * there: `<select><option>A</select>`, `<table><tr><td>x</table>`, `<div><p>x</div>`), so a meta after a closed
 * `<template><svg></svg></template>`, after `<svg><foreignObject><div><svg></svg></div></foreignObject></svg>`,
 * `<svg><foreignObject><table></table></foreignObject></svg>`, `<math><mtext><span>x</span></mtext></math>`,
 * `<select></select>` or `<select><input>`, or one that breaks out of an <svg>, counts. `noindex`: a meta anywhere in
 * the page, head (after `</head>` too, where HTML still puts it) or body (a body one only when no <frameset> throws the
 * body away: one the parser ignores, after a <body> tag, a <template>, decoded text or an element that sets frameset-ok
 * to not ok, in the body or an integration point, takes nothing), whose name is exactly robots or
 * googlebot (any case, no spaces) and whose content has a `noindex` or `none` token (split on commas and ASCII spaces).
 * `refresh`: the first refresh meta a browser acts on (parseRefresh, refreshActedOn) in the page's head (before
 * `</head>`, `<body>`, or the first element or text that ends the head; a later one isn't counted), or null. The
 * title is the first <title> outside a template and outside SVG or MathML; canonicals are <link rel=canonical>
 * elements outside a template and foreign content; links are every <a href>, a template's too; bases are every
 * <base href> in the page, wherever it is.
 * @param {string} html
 */
export function readDelistedPage(html) {
  const titles = []
  const canonicals = []
  const links = []
  const bases = []
  let headNoindex = false
  let bodyNoindex = false
  let refresh
  // Where the page's own elements go: head ("before head" and "in head" alike), after (after `</head>`, where a meta
  // still goes in the head: AFTER_HEAD_ELEMENTS) or body (the body has started, explicitly or not).
  let place = 'head'
  let template = 0
  // The open elements of the current SVG or MathML content, outermost first, each { name, ns }: ns is svg or math for
  // a foreign element, html for an HTML element inside an integration point. Foreign content is open while there are
  // any. An element made in foreign content takes its parent's namespace; an <svg> or <math> read by HTML's rules
  // (outside foreign content, or inside an integration point) starts its own, so foreign content can nest inside an
  // integration point (`<svg><foreignObject><div><svg>`). A template's content is tokenized like any other, so its SVG
  // and MathML are foreign content too.
  const foreign = []
  const top = () => foreign.at(-1)
  const isPoint = (e) => (e.ns === 'svg' && SVG_HTML_POINTS.has(e.name)) || (e.ns === 'math' && MATH_TEXT_POINTS.has(e.name))
  // Whether a start tag is read by HTML's rules inside foreign content: the current node is an SVG HTML integration
  // point (<foreignObject>, an SVG <title> or <desc>), a MathML text integration point (but for an <mglyph> or a
  // <malignmark> there), or an HTML element in one.
  const inPoint = (name = '') =>
    foreign.length > 0 && (top().ns === 'html' || (isPoint(top()) && !(top().ns === 'math' && (name === 'mglyph' || name === 'malignmark'))))
  // Whether the current node is an HTML element of one of these names inside an integration point.
  const pointHtml = (names) => foreign.length > 0 && top().ns === 'html' && names.has(top().name)
  // The name of the current node when it is an HTML element in an integration point, else ''.
  const htmlTop = (stack = foreign) => (stack.length > 0 && stack.at(-1).ns === 'html' ? stack.at(-1).name : '')
  // Where an end tag in an integration point's HTML closes (the index of the element it pops, those above it with
  // it), or -1: the element opened last, or the nearest one of its name with only CLOSES_THROUGH elements above it.
  const closesThrough = (name) => {
    if (htmlTop() === name) return foreign.length - 1
    const pass = CLOSES_THROUGH.get(name)
    if (!pass) return -1
    let k = foreign.length - 1
    while (k >= 0 && foreign[k].ns === 'html' && foreign[k].name !== name && pass(foreign[k].name)) k--
    return k >= 0 && foreign[k].ns === 'html' && foreign[k].name === name ? k : -1
  }
  // A table part (TABLE_PARENT) in an integration point's table, placed as HTML's table modes place it: it closes an
  // open cell or caption (and what IMPLIED_END closes in it), then the rows, sections and column groups it doesn't go
  // in, and implies the <tbody>, <tr> or <colgroup> it needs. Returns false, changing nothing, outside a table there.
  const openTablePart = (name) => {
    const s = foreign.slice()
    let k = s.length - 1
    while (k >= 0 && s[k].ns === 'html' && IMPLIED_END.has(s[k].name)) k--
    if (k >= 0 && s[k].ns === 'html' && ['td', 'th', 'caption'].includes(s[k].name)) s.length = k
    else if (k !== s.length - 1) return false
    for (;;) {
      const at = htmlTop(s)
      if (TABLE_PARENT[name].includes(at)) break
      if (at === 'table') {
        if (name === 'td' || name === 'th') s.push({ name: 'tbody', ns: 'html' }, { name: 'tr', ns: 'html' })
        else if (name === 'tr') s.push({ name: 'tbody', ns: 'html' })
        else if (name === 'col') s.push({ name: 'colgroup', ns: 'html' })
        break
      }
      if (TABLE_SECTIONS.has(at) && (name === 'td' || name === 'th')) {
        s.push({ name: 'tr', ns: 'html' })
        break
      }
      if (at === 'tr' || at === 'colgroup' || TABLE_SECTIONS.has(at)) s.pop()
      else return false
    }
    foreign.splice(0, foreign.length, ...s)
    return true
  }
  // What an HTML start tag in an integration point closes first, outside a table or select there: an open <option> (at
  // an <option> or <optgroup>), an open <li>, <dd> or <dt> (at another), a <p> (P_CLOSERS), a heading (at a heading).
  const impliedStartCloses = (name) => {
    const closeTo = (targets, pass) => {
      let k = foreign.length - 1
      while (k >= 0 && foreign[k].ns === 'html' && !targets.includes(foreign[k].name) && pass(foreign[k].name)) k--
      if (k >= 0 && foreign[k].ns === 'html' && targets.includes(foreign[k].name)) foreign.length = k
    }
    if ((name === 'option' || name === 'optgroup') && htmlTop() === 'option') foreign.pop()
    if (name === 'li') closeTo(['li'], (n) => LIST_ITEM_PASS.has(n))
    if (name === 'dd' || name === 'dt') closeTo(['dd', 'dt'], (n) => LIST_ITEM_PASS.has(n))
    if (P_CLOSERS.has(name)) closeTo(['p'], ordinary)
    if (HEADINGS.has(name) && HEADINGS.has(htmlTop())) foreign.pop()
  }
  // Once the reader meets markup it doesn't model, no later meta counts (it fails safe): any start tag inside a
  // MathML <annotation-xml> (or an SVG <mi>, a MathML <title> and the like, which are no integration points), an
  // <mglyph> or a <malignmark> in a MathML text integration point; inside an integration point, a start tag it doesn't
  // follow there (UNMODELED_IN_POINT, but for a table part openTablePart places; right inside a table or select there,
  // anything but its own parts: TABLE_CONTEXT, SELECT_CONTEXT), or text that isn't whitespace right inside a table
  // there; an end tag there that closes neither the element opened last nor one below elements HTML closes on the way
  // (closesThrough: HTML's rules may keep the integration point open, or close something else); and an end tag in
  // foreign content that closes no open SVG or MathML element above the nearest HTML one (`</p>`, `</br>`,
  // `</template>` or `</div>` there may close the foreign content, or the template, a different way). Text alone
  // inside an integration point (`<svg><title>Icon</title>`) is fine, and so is a table or a select there that closes
  // as it opened (`<svg><foreignObject><table></table></foreignObject></svg>`): HTML's rules then reset the insertion
  // mode from the elements still open, which the reader follows.
  let unsure = false
  // A browser may drop a meta inside a <select>, so none counts until the select closes: at its `</select>`, or at an
  // <input>, <keygen>, <textarea> or <select> start tag, which close it first.
  let select = false
  // HTML's frameset-ok flag: a <frameset> throws the body away, its metas with it, only while the flag is ok. A <body>
  // start tag, text (once its character references are decoded: `&#32;` is a space), or one of FRAMESET_NOT_OK, in the
  // body or inside an integration point, sets it to not ok, and a later <frameset> is then ignored. Inside a template
  // or a select nothing is counted, which only keeps a later <frameset> throwing the body away. A <template> sets it
  // to not ok as it opens, so a <frameset> inside one is ignored (one inside a template opened in a select still
  // counts, which only fails a page).
  let framesetOk = true
  let frameset = false
  const notOk = (name, a) => {
    if (template === 0 && !select && FRAMESET_NOT_OK.has(name) && !(name === 'input' && (a.type ?? '').toLowerCase() === 'hidden')) framesetOk = false
  }
  for (const t of htmlTokens(html, { foreign: () => foreign.length > 0 && top().ns !== 'html', htmlRules: () => foreign.length === 0 || inPoint() })) {
    if (t.type === 'text') {
      // Tree construction sees the text as the tokenizer decodes it (references, but not in a CDATA section), so a
      // space written `&#32;` is whitespace everywhere: it neither ends the head nor leaves after-head mode, and it
      // leaves frameset-ok as it was.
      const data = t.cdata ? t.data : decodeReferences(t.data)
      if (place !== 'body' && template === 0 && SOLID.test(data)) place = 'body'
      if (SOLID_FOR_FRAMESET.test(data) && template === 0 && !select) framesetOk = false
      if (pointHtml(TABLE_CONTEXT) && SOLID.test(data)) unsure = true // foster-parented
      continue
    }
    if (t.type === 'end') {
      if (foreign.length && top().ns === 'html') {
        // HTML's rules: an end tag closes an integration point's HTML element opened last here, or one below elements
        // HTML closes on the way (closesThrough: an <option> at `</select>`, a cell at `</table>`, a <p> at `</div>`).
        const at = closesThrough(t.name)
        if (at >= 0) foreign.length = at
        else unsure = true
      } else if (foreign.length) {
        // An end tag in foreign content closes the innermost open element of its name (and those inside it), never
        // past an HTML element inside an integration point.
        let at = foreign.length - 1
        while (at >= 0 && foreign[at].ns !== 'html' && foreign[at].name !== t.name) at--
        if (t.name !== 'p' && t.name !== 'br' && at >= 0 && foreign[at].ns !== 'html') foreign.length = at
        else unsure = true
      } else if (t.name === 'template' && template > 0) template--
      else if (template === 0 && t.name === 'select') select = false
      else if (template === 0 && place === 'head' && t.name === 'head') place = 'after'
      else if (template === 0 && ['body', 'html', 'br'].includes(t.name)) place = 'body'
      continue
    }
    const { name, attrs: a } = t
    // Every <base href>, wherever it is (a template's or SVG's too): delistedRedirect resolves the refresh against each
    // of them as well as the page's own URL, so a base the reader misplaces can only make a page fail.
    if (name === 'base' && a.href !== undefined) bases.push(a.href)
    if (foreign.length && !inPoint(name)) {
      // Foreign content's rules: an element in the parent's namespace, unless the tag breaks out.
      if (INTEGRATION_POINTS.has(top().name)) unsure = true
      if (!(BREAKOUT.has(name) || (name === 'font' && ['color', 'face', 'size'].some((x) => Object.hasOwn(a, x))))) {
        if (!t.selfClosing) foreign.push({ name, ns: top().ns })
        if (name === 'a' && a.href !== undefined) links.push(a.href)
        continue
      }
      // A breakout tag closes foreign elements up to the nearest integration point or HTML element, or all of them,
      // and is read again there by HTML's rules.
      while (foreign.length && !inPoint(name)) foreign.pop()
    }
    if (foreign.length) {
      // An HTML element inside an integration point (HTML ignores a self-closing slash), or new SVG or MathML
      // content there. No meta here counts. HTML's in-body rules (or in-table ones, which hand these to them) still
      // set frameset-ok here.
      if (TABLE_PARTS.has(name) && openTablePart(name)) {
        // A table part that HTML's table modes place, implied <tbody>, <tr> or <colgroup> and all: openTablePart has
        // pushed what it implies, and this element is pushed below (a <col> is void).
      } else if (pointHtml(TABLE_CONTEXT)) unsure = true
      else if (pointHtml(SELECT_CONTEXT)) {
        if (name !== 'option' && name !== 'optgroup') unsure = true
        else {
          // An <option> closes an open option; an <optgroup> closes an open option and then an open optgroup.
          if (top().name === 'option') foreign.pop()
          if (name === 'optgroup' && pointHtml(new Set(['optgroup']))) foreign.pop()
        }
      } else if (UNMODELED_IN_POINT.has(name)) unsure = true
      else impliedStartCloses(name)
      notOk(name, a)
      if (name === 'frameset' && framesetOk) frameset = true
      if (name === 'a' && a.href !== undefined) links.push(a.href)
      if (name === 'svg' || name === 'math') {
        if (!t.selfClosing) foreign.push({ name, ns: name })
      } else if (!VOID.has(name)) foreign.push({ name, ns: 'html' })
      continue
    }
    if (name === 'a' && a.href !== undefined) links.push(a.href)
    if (name === 'svg' || name === 'math') {
      if (template === 0) place = 'body'
      if (!t.selfClosing) foreign.push({ name, ns: name })
      continue
    }
    if (name === 'template') {
      // HTML's in-head rule for <template> (which the body uses too) sets frameset-ok to not ok, so a <frameset> after
      // it, inside the template or not, is ignored.
      notOk(name, a)
      template++ // a self-closing slash is ignored: the template stays open until </template>
      continue
    }
    if (template > 0) {
      if (name === 'frameset' && framesetOk) frameset = true
      continue
    }
    if (select && SELECT_CLOSERS.has(name)) {
      select = false
      if (name === 'select') continue // a <select> in a select closes it and is otherwise ignored
    }
    notOk(name, a)
    if (name === 'select') select = true
    if (name === 'frameset' && framesetOk) frameset = true
    if (place === 'head' && !HEAD_ELEMENTS.has(name)) place = 'body'
    else if (place === 'after' && !AFTER_HEAD_ELEMENTS.has(name)) place = 'body'
    if (name === 'title') titles.push((t.text ?? '').replace(/\s+/g, ' ').trim())
    else if (name === 'link' && (a.rel ?? '').toLowerCase().split(/[\t\n\f\r ]+/).includes('canonical')) canonicals.push(a.href ?? '')
    else if (name === 'meta' && !unsure && !select) {
      if (/^(robots|googlebot)$/i.test(a.name ?? '') && (a.content ?? '').split(/[\t\n\f\r ,]+/).some((x) => /^(noindex|none)$/i.test(x))) {
        // A meta after `</head>` goes in the head (HTML's after-head rules), so a <frameset> after it doesn't drop it.
        if (place !== 'body') headNoindex = true
        else bodyNoindex = true
      }
      // The first refresh a browser acts on is the one it follows; later ones are ignored. One it ignores (content
      // that doesn't parse, a URL that doesn't, a javascript: URL) doesn't count as first (refreshActedOn). Only one
      // before `</head>` is read: a later one never makes a page a redirect, so the page needs its noindex (one after
      // `</head>`, which HTML still puts in the head, isn't read either, which can only fail a page).
      if (place === 'head' && !refresh && (a['http-equiv'] ?? '').toLowerCase() === 'refresh' && a.content) {
        const parsed = parseRefresh(a.content)
        if (parsed && refreshActedOn(parsed)) refresh = parsed
      }
    }
  }
  return { title: titles[0] ?? '', canonicals, noindex: headNoindex || (bodyNoindex && !frameset), refresh: refresh ?? null, links, bases }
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
 * The URL paths the live router (platform aws/live/router) answers from a built page: the page's URL (pagePath), the
 * object's own key (it serves /about/index.html as it is), and each of those with a trailing slash, which the router
 * 301s to the URL without one, so a crawler must be let in to follow it. `/` has no slash form.
 * @param {string} file
 */
export function servedUrls(file) {
  const urls = [...new Set([pagePath(file), `/${file}`])]
  return [...urls, ...urls.filter((u) => u !== '/').map((u) => `${u}/`)]
}

/**
 * Whether a delisted page is a redirect, so needs no noindex: its head's refresh (readDelistedPage) navigates at once
 * (delay 0, the instant redirect search engines treat as one), to an http or https URL that parses (a javascript:,
 * data: or other URL isn't a redirect a crawler follows), and not back to the page itself (a page that reloads itself
 * is still a page). A delayed refresh shows the page first, so it is a page and needs its noindex.
 * A relative refresh URL resolves differently at each URL the page is served at (`url=index.html` from /old is
 * /index.html, but from /old/index.html it is the page itself), and a <base href> changes it again. So the refresh is
 * resolved against every served URL (servedUrls), and against each of the page's base URLs (`bases`, every <base href>
 * in it) resolved there; it is a redirect only if every one of those leaves the page. Same host on http counts as
 * the same site.
 * @param {{ delay: number, url: string | null } | null} refresh
 * @param {string} file @param {Set<string>} files @param {string | null} origin @param {string[]} [bases]
 */
export function delistedRedirect(refresh, file, files, origin, bases = []) {
  if (!refresh || refresh.delay !== 0 || refresh.url === null) return false
  const site = new URL(origin ?? 'https://site.invalid')
  for (const served of servedUrls(file)) {
    const doc = new URL(crawlPath(served), site)
    // A base that doesn't parse falls back to the page's own URL, which is tried anyway.
    const docBases = [doc, ...bases.flatMap((b) => (URL.canParse(b, doc) ? [new URL(b, doc)] : []))]
    for (const base of docBases) {
      let target
      try {
        target = new URL(refresh.url, base)
      } catch {
        return false
      }
      if (target.protocol !== 'https:' && target.protocol !== 'http:') return false
      if (target.hostname === site.hostname && fileFor(target.pathname, files) === file) return false
    }
  }
  return true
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
      // pages are checked below, once they are known), and still no sitemap anywhere, read the way crawlers read it.
      if (delistedRobots(read('robots.txt')).sitemaps.length) problems.push(`robots.txt names a sitemap, but ${why}`)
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
    // Delisted mode matches any case (Sitemap.XML is served at its own URL all the same); noindex mode as before.
    const sitemapFile = mode === 'delisted' ? /(^|\/)sitemap[^/]*\.xml$/i : /(^|\/)sitemap[^/]*\.xml$/
    for (const f of [...files].filter((x) => sitemapFile.test(x)).sort()) problems.push(`${f} is in the build, but ${why}`)
  }

  // Pages.
  const pages = new Map()
  // Delisted mode takes every page the release publishes as one (lib/build.mjs isPage: .html or .htm, any case);
  // indexed and noindex modes keep their .html filter.
  const htmlFiles = [...files].filter((f) => (mode === 'delisted' ? isPage(f) : f.endsWith('.html'))).sort()
  // Delisted mode checks every built file as a page of its own, keyed by file: two files can share a pagePath
  // (guide.html and guide.html/index.html are both /guide.html) yet each is served at a URL of its own, so neither may
  // hide the other. Such files are named by their own URL (`/${file}`) instead.
  const sharedPath = new Map()
  for (const file of htmlFiles) sharedPath.set(pagePath(file), (sharedPath.get(pagePath(file)) ?? 0) + 1)
  for (const file of htmlFiles) {
    if (mode === 'delisted') {
      const page = readDelistedPage(read(file))
      const shown = sharedPath.get(pagePath(file)) > 1 ? `/${file}` : pagePath(file)
      if (!delistedRedirect(page.refresh, file, files, origin, page.bases)) pages.set(file, { file, path: shown, ...page })
      continue
    }
    const page = parsePage(read(file))
    if (!page.redirect) pages.set(pagePath(file), { file, path: pagePath(file), ...page })
  }
  if (mode === 'delisted' && files.has('robots.txt')) {
    // Every URL the live router answers from a built page, redirect and error pages included (servedUrls), must be
    // fetchable by every crawler under any reading of robots.txt (scripts/lib/robots.mjs), or a crawler never sees the
    // page's noindex or redirect and the URL stays in its index.
    const servedAt = [...new Set(['/', ...htmlFiles.flatMap(servedUrls)])]
    for (const b of blockedPaths(read('robots.txt'), servedAt)) {
      problems.push(`robots.txt blocks ${b.path} (line ${b.line}, ${b.rule}, in ${b.reading} reading), but the site is delisted: crawlers must reach each page to see its noindex and drop it`)
    }
  }
  const titles = new Map()
  for (const page of pages.values()) {
    const p = page.path
    if (!page.title) problems.push(`${p} has no <title>`)
    else titles.set(page.title, [...(titles.get(page.title) ?? []), p])

    if (page.canonicals.length > 1) problems.push(`${p} has ${page.canonicals.length} canonicals; a page has one`)
    if (mode === 'delisted' && !page.noindex && !ERROR_FILES.has(page.file)) {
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
  let picked
  try {
    picked = modeFrom(process.env)
  } catch (err) {
    console.log(`::error::${err.message}`)
    process.exit(1)
  }
  const { mode, note } = picked
  if (note) console.log(`::warning::${note}`)
  // Delisted mode reads every page the release publishes as one (.htm and any case too: isPage); the others as before.
  const wanted = mode === 'delisted' ? (x) => isPage(x) || /\.(xml|txt)$/i.test(x) : (x) => /\.(html|xml|txt)$/.test(x)
  const text = new Map()
  for (const f of list.filter(wanted)) text.set(f, await readFile(path.join(root, f), 'utf8'))
  const result = checkBuild({ files: new Set(list), read: (f) => text.get(f) ?? '', siteUrl: siteUrlFor(mode, process.env), mode })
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
