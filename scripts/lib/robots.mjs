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

// Delisted mode (ci-site's SEO check) asks the opposite question: may every crawler fetch every page? That needs
// robots.txt read the way crawlers really read it, so the rest of this file follows Google's robots.txt
// specification and its open-source parser (google/robotstxt), RFC 9309 where they agree. robotsGroups above stays
// as it is for the noindex check.

// Google's parser reads a line's key by prefix, case-insensitively, and accepts these common misspellings.
const KEYS = [
  ['user-agent', ['user-agent', 'useragent', 'user agent']],
  ['allow', ['allow']],
  ['disallow', ['disallow', 'dissallow', 'dissalow', 'disalow', 'diasllow', 'disallaw']],
  ['sitemap', ['sitemap', 'site-map']],
]

/** A line's kind: user-agent, allow, disallow, sitemap or unknown. @param {string} key */
function keyKind(key) {
  const k = key.toLowerCase()
  for (const [kind, prefixes] of KEYS) if (prefixes.some((p) => k.startsWith(p))) return kind
  return 'unknown'
}

/**
 * One robots.txt line's key and value, or null: a comment runs from # to the end of the line; key and value are split
 * by the first colon or, with no colon, by whitespace when the line is exactly two words (as Google's parser does).
 * @param {string} raw
 */
function keyValue(raw) {
  const line = raw.replace(/#.*/, '').trim()
  const colon = line.indexOf(':')
  if (colon >= 0) {
    const key = line.slice(0, colon).trim()
    return key ? { key, value: line.slice(colon + 1).trim() } : null
  }
  const words = line.split(/[ \t]+/)
  return words.length === 2 ? { key: words[0], value: words[1] } : null
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/
const HEX = /^[0-9A-Fa-f]{2}$/

/**
 * A URL path or rule path in one canonical form, so the two compare as RFC 9309 says: each non-ASCII character (and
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
 * The URL path a crawler requests for a page served at `pagePath` (a file system path like `/café` or `/404.html`):
 * what a browser's URL parser percent-encodes in a path (space, control and non-ASCII characters, `"#%<>?\`{}`) is
 * encoded, then the result is normalized like a rule path.
 * @param {string} pagePath
 */
export function crawlPath(pagePath) {
  const encoded = [...pagePath].map((c) => (/^[\x21-\x7e]$/.test(c) && !'"#%<>?`{}'.includes(c) ? c : encodeURIComponent(c).replace(/[!'()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`))).join('')
  return normalizeRobotsPath(encoded)
}

/**
 * robots.txt as crawlers read it: its sitemaps, and its groups, each { agents, rules }. A group is a run of user-agent
 * lines and the rules after it; only an allow or disallow line ends the run, so a Crawl-delay, a Sitemap or an unknown
 * line between two user-agent lines leaves them in one group. Rules before any user-agent line belong to no group. An
 * agent is `*` (every crawler no other group names; Google also reads `* anything` as `*`) or its product token: the
 * leading letters, `_` and `-`, lower-cased, so `Googlebot/2.1` is `googlebot`. Rule paths are normalized
 * (normalizeRobotsPath); an Allow ending in `/index.htm` or `/index.html` also allows its folder (`/dir/$`), as
 * Google does.
 * @param {string} text
 * @returns {{ sitemaps: string[], groups: { agents: string[], rules: { field: string, value: string, raw: string }[] }[] }}
 */
export function crawlerRobots(text) {
  const sitemaps = []
  const groups = []
  let group = null
  for (const raw of text.replace(/^﻿/, '').split(/\r\n|\r|\n/)) {
    const kv = keyValue(raw)
    if (!kv) continue
    const kind = keyKind(kv.key)
    if (kind === 'sitemap') sitemaps.push(kv.value)
    else if (kind === 'user-agent') {
      if (!group || group.rules.length || group.ruled) {
        group = { agents: [], rules: [], ruled: false }
        groups.push(group)
      }
      const v = kv.value
      group.agents.push(v.startsWith('*') && (v.length === 1 || /\s/.test(v[1])) ? '*' : (/^[A-Za-z_-]*/.exec(v)[0] || '').toLowerCase())
    } else if ((kind === 'allow' || kind === 'disallow') && group) {
      group.ruled = true
      const value = normalizeRobotsPath(kv.value)
      group.rules.push({ field: kind, value, raw: `${kind === 'allow' ? 'Allow' : 'Disallow'}: ${kv.value}` })
      const slash = value.lastIndexOf('/')
      if (kind === 'allow' && slash >= 0 && value.slice(slash).startsWith('/index.htm')) group.rules.push({ field: 'allow', value: `${value.slice(0, slash + 1)}$`, raw: `Allow: ${kv.value}` })
    }
  }
  return { sitemaps, groups: groups.map(({ agents, rules }) => ({ agents, rules })) }
}

/**
 * Whether a robots.txt rule path (`*` matches any run of characters, a final `$` anchors the end) matches a URL path.
 * A rule matches from the start of the path, as RFC 9309 and Google say. Both are expected normalized
 * (normalizeRobotsPath, crawlPath).
 * @param {string} rule @param {string} urlPath
 */
export function ruleMatches(rule, urlPath) {
  const anchored = rule.endsWith('$')
  const body = anchored ? rule.slice(0, -1) : rule
  const pattern = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${pattern}${anchored ? '$' : ''}`, 's').test(urlPath)
}

/**
 * The rule that decides whether a crawler following these rules may fetch a URL path, or null when none matches (the
 * path is allowed). Google's precedence (RFC 9309): the most specific rule, the longest path, wins; between an allow
 * and a disallow of the same length, the allow wins. Empty rules match nothing.
 * @param {{ field: string, value: string }[]} rules @param {string} urlPath
 */
export function decidingRule(rules, urlPath) {
  let best = null
  for (const r of rules) {
    if (r.value === '' || !ruleMatches(r.value, urlPath)) continue
    if (!best || r.value.length > best.value.length || (r.value.length === best.value.length && r.field === 'allow')) best = r
  }
  return best
}

/**
 * Every page some crawler may not fetch under this robots.txt. A crawler follows the rules of every group naming its
 * token, merged, and only those; a crawler no group names follows the `*` groups, merged, or fetches everything when
 * there are none. So checking each named token and `*` covers every crawler. An agent token that is empty (a value
 * like `/bot`) names no crawler.
 * @param {string} text @param {string[]} pagePaths the paths pages are served at (pagePath in seoCheck.mjs)
 * @returns {{ agent: string, path: string, rule: string }[]}
 */
export function blockedPaths(text, pagePaths) {
  const byAgent = new Map()
  for (const g of crawlerRobots(text).groups) {
    for (const a of g.agents) if (a) byAgent.set(a, [...(byAgent.get(a) ?? []), ...g.rules])
  }
  const blocked = []
  for (const [agent, rules] of byAgent) {
    for (const p of pagePaths) {
      const r = decidingRule(rules, crawlPath(p))
      if (r?.field === 'disallow') blocked.push({ agent, path: p, rule: r.raw ?? `Disallow: ${r.value}` })
    }
  }
  return blocked
}
