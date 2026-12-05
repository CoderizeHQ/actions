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

/**
 * Whether a robots.txt rule path (`*` matches any run of characters, a final `$` anchors the end) matches a URL path.
 * A rule matches from the start of the path, as RFC 9309 and Google say.
 * @param {string} rule @param {string} urlPath
 */
export function ruleMatches(rule, urlPath) {
  const anchored = rule.endsWith('$')
  const body = anchored ? rule.slice(0, -1) : rule
  const pattern = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(urlPath)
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
 * Every URL path some crawler may not fetch under this robots.txt: for each group (the rules of every group naming the
 * same agent are one set, as crawlers merge them), each path its deciding rule disallows. A crawler no group names
 * follows `User-agent: *`, or may fetch everything when there is none, so checking every group covers every crawler.
 * @param {string} text @param {string[]} urlPaths
 * @returns {{ agent: string, path: string, rule: string }[]}
 */
export function blockedPaths(text, urlPaths) {
  const byAgent = new Map()
  for (const g of robotsGroups(text)) for (const a of g.agents) byAgent.set(a, [...(byAgent.get(a) ?? []), ...g.rules])
  const blocked = []
  for (const [agent, rules] of byAgent) {
    for (const p of urlPaths) {
      const r = decidingRule(rules, p)
      if (r?.field === 'disallow') blocked.push({ agent, path: p, rule: `Disallow: ${r.value}` })
    }
  }
  return blocked
}
