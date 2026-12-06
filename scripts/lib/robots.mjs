// robots.txt for a site kept out of search (platform's noindex exception), shared by ci-site's SEO check and release:
// "closed to every crawler" means no crawler may fetch anything, whatever group it falls into. A crawler follows the
// most specific group naming it and only that one, so a `User-agent: *` group with `Disallow: /` isn't enough when
// another group (Googlebot, say) allows something, and an `Allow:` line opens what `Disallow: /` closed.

/**
 * The robots.txt groups, each { agents, rules: [{ field, value }] }. Consecutive User-agent lines share one group;
 * lines before any User-agent are ignored, as crawlers ignore them.
 * @param {string} text
 */
export function robotsGroups(text) {
  const groups = []
  let group = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    const field = m[1].toLowerCase()
    const value = m[2].trim()
    if (field === 'user-agent') {
      if (!group || group.closed) {
        group = { agents: [], rules: [], closed: false }
        groups.push(group)
      }
      group.agents.push(value.toLowerCase())
    } else if (field !== 'sitemap' && group) {
      // Any other line in a group (a rule, Crawl-delay, ...) ends its run of User-agent lines: the next one starts a
      // new group. Sitemap lines belong to no group.
      group.closed = true
      if (field === 'disallow' || field === 'allow') group.rules.push({ field, value })
    }
  }
  return groups.map(({ agents, rules }) => ({ agents, rules }))
}

/**
 * Why a robots.txt doesn't close the site to every crawler ([] when it does): a `User-agent: *` group must exist, and
 * every group must have `Disallow: /` and no `Allow:` with a path.
 * @param {string} text
 * @returns {string[]}
 */
export function notClosedToEveryCrawler(text) {
  const groups = robotsGroups(text)
  const problems = []
  if (!groups.some((g) => g.agents.includes('*'))) problems.push('robots.txt has no `User-agent: *` group')
  for (const g of groups) {
    const who = g.agents.join(', ')
    if (!g.rules.some((r) => r.field === 'disallow' && r.value === '/')) problems.push(`robots.txt's group for ${who} doesn't disallow /`)
    for (const r of g.rules) if (r.field === 'allow' && r.value !== '') problems.push(`robots.txt's group for ${who} allows ${r.value}`)
  }
  return problems
}


// Delisted mode (ci-site's SEO check) asks the opposite question: may every crawler fetch every page? Crawlers don't
// agree on how to read robots.txt. Google's parser and RFC 9309 differ on misspelt keys, on percent-encoding and on an
// Allow of /index.html, and older parsers end a group at a blank line or at any line they don't know. So delisted mode
// doesn't pick one reading: it passes a URL only when no reading blocks it, and where readings differ it fails. It
// never needs to form groups or match agents to do that:
// - A rule run is an unbroken run of `Allow:` and `Disallow:` lines. Any other line ends it: a User-agent, a blank
//   line, a Crawl-delay, a Sitemap, or an unknown or misspelt key. Comment-only lines don't. Every reading keeps a run
//   inside one group, so an Allow can only be counted on to open what a Disallow in its own run closes.
// - A Disallow is any line some crawler reads as one: the key `disallow` exactly, or one of Google's prefixes and
//   misspellings (`Disallowed:`, `Dissallow:`, `Disallow /x` with no colon). A form only some crawlers accept is a run
//   of its own, so no Allow opens what it closes. Rules before the first User-agent line count too. An Allow counts
//   only with the key `allow` exactly and a colon.
// - A Disallow that matches the URL blocks it unless an Allow in its run also matches and is at least as long (RFC 9309
//   and Google: the longest rule wins, an allow winning a tie). Only an Allow every crawler reads counts (overrides):
//   its value must be a valid RFC 9309 path-pattern (section 2.2: a `/` and then no space or control character), so
//   `Allow: *` opens nothing (and ends its run, as a line a parser can't read). That is judged on the line trimmed of
//   spaces and horizontal tabs only, RFC 9309's whitespace, so `Allow: /` followed by a vertical tab or a form feed
//   fails it (strictAllow), as does a comment holding a control character other than a tab (`Allow: / # x` and a
//   vertical tab), or a line holding a byte that isn't valid UTF-8 (U+FFFD once decoded), and its line must end within
//   the first
//   500 KiB, the most of the file Google parses. A Disallow past that point still counts, since other crawlers read on.
//   That must hold in every comparison crawlers make
//   (READINGS): the rule as written, escaped as Google's matcher escapes it, or normalized as RFC 9309 says, against
//   the URL path as a browser sends it (upper-case hex), or with lower-case hex for the readings that don't normalize.
// - Google's extra Allow for /index.html (it also allows the folder, `/dir/`) is never granted, since other crawlers
//   don't have it.
// - Keys and values are trimmed of ASCII whitespace only, as Google's parser does, so a non-breaking space at the end
//   of an Allow stays in it (and the Allow then opens nothing). A Disallow is also tried with Unicode spaces trimmed.
// - Each page is checked bare and with a query string (`/about?ref=directory`, the same page): `Disallow: /about?`
//   blocks it unless an Allow at least as long opens every query the Disallow closes (allowCoversQueries), so an
//   identical `Disallow: /about?ref=directory$` and `Allow: /about?ref=directory$` pass.
// - Each page is checked in each form a link can carry (requestForms): as a browser sends it (`/a+b`) and with every
//   segment percent-encoded (`/a%2Bb`), which the live router serves from the same object. A Disallow holding a
//   percent-encoding is also read decoded against the page's path (`Disallow: /a%2Bb` closes /a+b in some form), and
//   only an Allow identical to it is counted on to reopen that (it ties the Disallow in every form and reading).

// Google's parser reads a key by prefix, case-insensitively, and takes these misspellings of disallow.
const LOOSE_DISALLOW = ['disallow', 'dissallow', 'dissalow', 'disalow', 'diasllow', 'disallaw']
const SITEMAP_KEYS = ['sitemap', 'site-map']

const UNRESERVED = /^[A-Za-z0-9\-._~]$/
const HEX = /^[0-9A-Fa-f]{2}$/

/**
 * Trims ASCII whitespace only, as Google's parser does: a non-breaking space or another Unicode space at either end
 * stays part of the key or value (JavaScript's trim() would drop it, and with it the difference between readings).
 * @param {string} value
 */
export const asciiTrim = (value) => value.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '')

/**
 * A URL path or rule path in RFC 9309's canonical form, so the two compare as it says: each non-ASCII character (and
 * space or a control character) becomes its UTF-8 bytes percent-encoded, every percent-encoding is upper-case, and a
 * percent-encoded unreserved character (letters, digits, - . _ ~) is decoded. `/café`, `/caf%c3%a9` and `/caf%C3%A9`
 * all become `/caf%C3%A9`; `/%61bout` becomes `/about`. `*` and `$` are left alone (rule patterns).
 * @param {string} value
 */
export function normalizeRobotsPath(value) {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    const pair = String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0)
    if (b === 0x25 && i + 2 < bytes.length && HEX.test(pair)) {
      const c = String.fromCharCode(parseInt(pair, 16))
      out += UNRESERVED.test(c) ? c : `%${pair.toUpperCase()}`
      i += 2
    } else if (b >= 0x80 || b <= 0x20 || b === 0x7f) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`
    else out += String.fromCharCode(b)
  }
  return out
}

/**
 * A rule path the way Google's matcher (google/robotstxt, MaybeEscapePattern) escapes it: each non-ASCII byte is
 * percent-encoded and an existing percent-encoding is upper-cased, but nothing is ever decoded, so `/%61bout` stays
 * `/%61bout` and never matches /about.
 * @param {string} value
 */
export function googleRulePath(value) {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    const pair = String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0)
    if (b === 0x25 && i + 2 < bytes.length && HEX.test(pair)) {
      out += `%${pair.toUpperCase()}`
      i += 2
    } else if (b >= 0x80) out += `%${b.toString(16).toUpperCase()}`
    else out += String.fromCharCode(b)
  }
  return out
}

/**
 * The URL path a crawler requests for a page served at `urlPath` (a file system path like `/café` or `/404.html`), as
 * a browser's URL parser sends it: space, control and non-ASCII characters and `"#%<>?\`{}` percent-encoded, in
 * upper-case hex, everything else as it is.
 * @param {string} urlPath
 */
export function crawlPath(urlPath) {
  return [...urlPath]
    .map((c) => (/^[\x21-\x7e]$/.test(c) && !'"#%<>?`{}'.includes(c) ? c : encodeURIComponent(c).replace(/[!'()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`)))
    .join('')
}

/**
 * The same page's URL path with every segment through encodeURIComponent (`/a+b` is `/a%2Bb`): the other form a link
 * can carry, which the live router serves from the same object (lib/build.mjs redirectKeys counts it too).
 * @param {string} urlPath
 */
export const componentPath = (urlPath) => urlPath.split('/').map((s) => encodeURIComponent(s)).join('/')

/**
 * The URL paths a crawler may request for a page served at `urlPath`, each { shown, url } (url as sent): the browser's
 * form (crawlPath) and the encoded-segment form (componentPath) when it differs. `shown` names it in a problem.
 * @param {string} urlPath
 */
export function requestForms(urlPath) {
  const forms = [{ shown: urlPath, url: crawlPath(urlPath) }]
  const encoded = componentPath(urlPath)
  if (encoded !== forms[0].url) forms.push({ shown: encoded, url: encoded })
  return forms
}

/**
 * A rule path with every percent-encoding decoded (as UTF-8; a byte that isn't valid UTF-8 becomes U+FFFD), `*` and `$`
 * left alone: what the rule closes on the live router, which decodes the URL path before it looks the object up.
 * @param {string} value
 */
export function decodedRulePath(value) {
  const bytes = []
  const raw = Buffer.from(value, 'utf8')
  for (let i = 0; i < raw.length; i++) {
    const pair = String.fromCharCode(raw[i + 1] ?? 0, raw[i + 2] ?? 0)
    if (raw[i] === 0x25 && i + 2 < raw.length && HEX.test(pair)) {
      bytes.push(parseInt(pair, 16))
      i += 2
    } else bytes.push(raw[i])
  }
  return Buffer.from(bytes).toString('utf8')
}

const lowerHex = (p) => p.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())

/**
 * The comparisons crawlers make between a rule path and the URL path they request (as sent: requestForms): [name, rule
 * form, URL form]. A reading that doesn't normalize also meets the URL with lower-case hex (a link can carry it, and
 * the crawler requests what it found); RFC 9309 normalizes both sides.
 */
export const READINGS = [
  ['as written', (v) => v, (u) => u],
  ['as written', (v) => v, lowerHex],
  ["Google's", googleRulePath, (u) => u],
  ["Google's", googleRulePath, lowerHex],
  ["RFC 9309's", normalizeRobotsPath, normalizeRobotsPath],
]

/**
 * Whether a rule (a crawler's form of it, as ruleMatches takes) matches some URL made of `urlPath`, a `?` and any
 * query string: the same page, requested from a link that carries a query (`/about?ref=directory`).
 * @param {string} rule @param {string} urlPath
 */
export function ruleMatchesSomeQuery(rule, urlPath) {
  const url = `${urlPath}?`
  const anchored = rule.endsWith('$')
  const body = anchored ? rule.slice(0, -1) : rule
  const star = body.indexOf('*')
  // Up to its first `*` the rule is literal; after it, the `*` can take the rest of `url` and the query can be
  // whatever the rest of the rule asks for.
  if (star >= 0) return url.startsWith(body.slice(0, star)) || body.slice(0, star).startsWith(url)
  return body.startsWith(url) || (!anchored && url.startsWith(body))
}

/**
 * Whether an Allow (a crawler's form of it) matches every URL made of `urlPath` and a query: it matches a prefix of
 * `urlPath?` and has no `$` anchor.
 * @param {string} rule @param {string} urlPath
 */
export const ruleMatchesEveryQuery = (rule, urlPath) => !rule.endsWith('$') && ruleMatches(rule, `${urlPath}?`)

/**
 * Whether an Allow (a crawler's form of it) matches every URL made of `urlPath` and a query that a Disallow (in the
 * same form) matches, so it reopens all the queries that Disallow closes, and maybe more. Every URL the Disallow matches
 * starts with its literal part (up to its first `*`) and with `urlPath?`, so with the longer of the two: an Allow with
 * no `$` that matches that witness matches all of them. A Disallow with no `*` and a `$` matches one URL only, so the
 * Allow need only match that one. An identical Allow matches the same URLs. Anything else (an Allow covering the
 * Disallow's queries only together with another Allow) isn't counted, so the page fails rather than passes.
 * @param {string} allow @param {string} disallow @param {string} urlPath
 */
export function allowCoversQueries(allow, disallow, urlPath) {
  if (allow === disallow) return true
  const url = `${urlPath}?`
  const anchored = disallow.endsWith('$')
  const body = anchored ? disallow.slice(0, -1) : disallow
  const star = body.indexOf('*')
  if (star < 0 && anchored) return ruleMatches(allow, body)
  const literal = star < 0 ? body : body.slice(0, star)
  return !allow.endsWith('$') && ruleMatches(allow, literal.length > url.length ? literal : url)
}

// Google parses only the first 500 KiB of a robots.txt and ignores the rest.
export const GOOGLE_ROBOTS_LIMIT = 500 * 1024

/**
 * Whether a rule from delistedRobots is an Allow every crawler reads, so it may reopen what a Disallow in its run
 * closes: a valid RFC 9309 path-pattern (a `/`, then no space, control character or DEL) on a line that ends within
 * Google's 500 KiB. `Allow: *` and `Allow: about` are no path-pattern, and a strict parser drops them.
 * @param {{ field: string, value: string, end: number }} rule
 */
export const overrides = (rule) => rule.field === 'allow' && PATH_PATTERN.test(rule.value) && rule.end <= GOOGLE_ROBOTS_LIMIT

// RFC 9309's path-pattern: a `/`, then anything but a space, a control character or DEL (`#` starts a comment).
const PATH_PATTERN = /^\/[^\x00-\x20\x7f]*$/

// RFC 9309's comment (section 2.2): a `#`, then any characters but control characters other than a horizontal tab.
// DEL is refused too, as PATH_PATTERN refuses it, which only fails more files.
const COMMENT = /^#[^\x00-\x08\x0a-\x1f\x7f]*$/

// RFC 9309's whitespace (section 2.2: SP and HTAB), the only characters a strict parser trims around a key or value.
const rfcTrim = (value) => value.replace(/^[ \t]+|[ \t]+$/g, '')

/**
 * Whether a line delistedRobots reads as an Allow (the key `allow` and a colon) is also one a strict RFC 9309 parser
 * reads, trimming only spaces and horizontal tabs: its key is `allow`, its value is empty (an Allow that matches
 * nothing) or a path-pattern, and its comment, if any, is an RFC 9309 comment. `Allow: *`, `Allow: about`,
 * `Allow: /` followed by a vertical tab or a form feed, a form feed before the key, `Allow: / # x` with a vertical
 * tab in the comment, and a line holding U+FFFD (a byte that isn't valid UTF-8, as the file is decoded) all fail it.
 * @param {string} raw the line @param {number} comment where its `#` is, or -1
 */
function strictAllow(raw, comment) {
  // A byte that isn't valid UTF-8 reaches here as U+FFFD (the CLI reads robots.txt with a replacing decoder), where a
  // strict parser may drop the line, so a line holding one is no Allow every crawler reads.
  if (raw.includes('\uFFFD')) return false
  if (comment >= 0 && !COMMENT.test(raw.slice(comment))) return false
  const content = rfcTrim(comment >= 0 ? raw.slice(0, comment) : raw)
  const colon = content.indexOf(':')
  if (colon < 0 || rfcTrim(content.slice(0, colon)).toLowerCase() !== 'allow') return false
  const value = rfcTrim(content.slice(colon + 1))
  return value === '' || PATH_PATTERN.test(value)
}

const compiled = new Map()

/**
 * Whether a robots.txt rule path (`*` matches any run of characters, a final `$` anchors the end) matches a URL path.
 * A rule matches from the start of the path, as RFC 9309 and Google say. Each rule's pattern is compiled once.
 * @param {string} rule @param {string} urlPath
 */
export function ruleMatches(rule, urlPath) {
  let re = compiled.get(rule)
  if (!re) {
    const anchored = rule.endsWith('$')
    const body = anchored ? rule.slice(0, -1) : rule
    const pattern = body
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')
    re = new RegExp(`^${pattern}${anchored ? '$' : ''}`, 's')
    compiled.set(rule, re)
  }
  return re.test(urlPath)
}

/**
 * robots.txt read for delisted mode: its sitemaps (any line whose key a crawler reads as Sitemap), and its rule runs
 * (above), each a list of { field: 'allow' | 'disallow', value, line, raw, end }. `end` is the UTF-8 byte offset in the
 * file where the rule's line ends (byte order mark included), for Google's 500 KiB limit. A Disallow only some crawlers
 * read as one is a run by itself.
 * @param {string} text
 * @returns {{ sitemaps: string[], runs: { field: string, value: string, line: number, raw: string, end: number }[][] }}
 */
export function delistedRobots(text) {
  const sitemaps = []
  const runs = []
  let run = null
  const end = () => {
    run = null
  }
  const bom = text.startsWith('\uFEFF')
  // The line breaks are kept (odd indices) so each line's byte offset can be counted.
  const parts = (bom ? text.slice(1) : text).split(/(\r\n|\r|\n)/)
  let offset = bom ? 3 : 0
  parts
    .filter((_, k) => k % 2 === 0)
    .forEach((raw, n) => {
      const line = n + 1
      const lineEnd = offset + Buffer.byteLength(raw, 'utf8')
      offset = lineEnd + (parts[2 * n + 1]?.length ?? 0)
      const comment = raw.indexOf('#')
      const content = asciiTrim(comment >= 0 ? raw.slice(0, comment) : raw)
      if (!content) {
        if (comment < 0) end() // a blank line ends a run; a comment-only line doesn't
        return
      }
      const colon = content.indexOf(':')
      let key
      let value
      if (colon >= 0) {
        key = asciiTrim(content.slice(0, colon)).toLowerCase()
        value = asciiTrim(content.slice(colon + 1))
      } else {
        const words = content.split(/[ \t]+/)
        if (words.length !== 2) return end()
        key = words[0].toLowerCase()
        value = words[1]
      }
      if (SITEMAP_KEYS.some((k) => key.startsWith(k))) sitemaps.push(value)
      // An Allow a strict parser can't read ends the run, as an older parser ends its group there: no Allow after it
      // reopens what a Disallow before it closed. RFC 9309's whitespace is only space and horizontal tab, so the line
      // is read again trimmed of those alone (strictAllow): `Allow: /` followed by a vertical tab or a form feed has
      // the value `/\v` there, no path-pattern, though asciiTrim reads it as `/`.
      if (colon >= 0 && key === 'allow' && !strictAllow(raw, comment)) return end()
      if (colon >= 0 && (key === 'allow' || key === 'disallow')) {
        run ??= []
        if (!run.length) runs.push(run)
        run.push({ field: key, value, line, raw: `${key === 'allow' ? 'Allow' : 'Disallow'}: ${value}`, end: lineEnd })
        return
      }
      end()
      // A key with Unicode spaces around it (`\u00a0Disallow`) is a Disallow to a parser that trims them all.
      if (LOOSE_DISALLOW.some((k) => key.trim().startsWith(k))) runs.push([{ field: 'disallow', value, line, raw: content, end: lineEnd }])
    })
  return { sitemaps, runs }
}

/**
 * The first rule in robots.txt that blocks some crawler from each URL path (none: every crawler may fetch it), read as
 * above. Each path is checked bare and with a query string (`/about?…`): a Disallow that matches some query blocks
 * the path unless an Allow at least as long opens every query it closes (ruleMatchesSomeQuery, allowCoversQueries). A
 * Disallow whose value starts with neither `/` nor `*` is also tried with a `/` in front, as a crawler may read it,
 * and one with Unicode spaces at an end is also tried without them; an Allow is taken only as written, and only when
 * every crawler reads it (overrides). Empty rules match nothing. Each path is checked in every request form (requestForms), and a block names the form it hit.
 * @param {string} text @param {string[]} urlPaths the URL paths to check, unencoded (`/café`)
 * @returns {{ path: string, line: number, rule: string, reading: string }[]}
 */
export function blockedPaths(text, urlPaths) {
  const { runs } = delistedRobots(text)
  const blocked = []
  for (const p of urlPaths) {
    for (const { shown, url: sent } of requestForms(p)) {
      const hit = firstBlock(runs, p, sent)
      if (hit) blocked.push({ path: hit.query ? `${shown}?…` : shown, line: hit.line, rule: hit.rule, reading: hit.reading })
    }
  }
  return blocked
}

/**
 * The first Disallow that blocks the URL `sent` (one request form of the page served at `urlPath`), bare or with a
 * query, in any reading; or null. A Disallow holding a percent-encoding is also read decoded (decodedRulePath) against
 * the page's own path: it closes some encoded form of the page on the live router, and only an identical Allow is
 * counted on to reopen every such form.
 */
function firstBlock(runs, urlPath, sent) {
  for (const run of runs) {
    for (const d of run) {
      if (d.field !== 'disallow' || d.value === '') continue
      const values = [...new Set([d.value, d.value.trim()])].filter((v) => v !== '').flatMap((v) => (/^[/*]/.test(v) ? [v] : [v, `/${v}`]))
      for (const [reading, rule, url] of READINGS) {
        const u = url(sent)
        const allows = run.filter(overrides).map((a) => rule(a.value))
        for (const v of values) {
          const dv = rule(v)
          if (ruleMatches(dv, u) && !allows.some((a) => a.length >= dv.length && ruleMatches(a, u))) return { line: d.line, rule: d.raw, reading, query: false }
          if (ruleMatchesSomeQuery(dv, u) && !allows.some((a) => a.length >= dv.length && allowCoversQueries(a, dv, u))) return { line: d.line, rule: d.raw, reading, query: true }
        }
      }
      for (const v of values.filter((x) => /%[0-9A-Fa-f]{2}/.test(x))) {
        // An identical Allow every crawler reads matches whatever the Disallow matches, in every form and reading, and
        // is as long, so it wins every tie: the Disallow closes nothing then.
        if (run.some((a) => overrides(a) && a.value === v)) continue
        const dv = decodedRulePath(v)
        if (ruleMatches(dv, urlPath)) return { line: d.line, rule: d.raw, reading: 'decoded', query: false }
        if (ruleMatchesSomeQuery(dv, urlPath)) return { line: d.line, rule: d.raw, reading: 'decoded', query: true }
      }
    }
  }
  return null
}
