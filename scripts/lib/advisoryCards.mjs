/** One decision per GHSA, with path evidence collected across the whole run. */
export function buildCards({ repos, runAt }) {
  const groups = new Map()
  for (const { repo, advisories } of repos) {
    for (const row of advisories.filter(row => row.decision === 'flag')) {
      if (!groups.has(row.ghsa)) groups.set(row.ghsa, new Map())
      const affected = groups.get(row.ghsa)
      if (!affected.has(repo)) affected.set(repo, [])
      affected.get(repo).push(row)
    }
  }
  const expires = new Date(Date.parse(runAt) + 30 * 86400000).toISOString().slice(0, 10)
  return Array.from(groups, ([ghsa, affected]) => {
    const [first] = affected.values().next().value
    const title = `Advisory ${ghsa} (${first.package}, ${first.severity}): no in-major fix in ${affected.size} repos`
    const lines = [first.title, first.url || `https://github.com/advisories/${ghsa}`,
      `vulnerable_versions: ${first.vulnerable}`, `patched_versions: ${first.patched || '(none)'}`, '',
      '| Repo | Locked versions | Dependents |', '| --- | --- | --- |']
    let shared
    for (const [repo, rows] of affected) {
      const dependents = new Set()
      for (const row of rows) {
        for (const path of row.paths?.length ? row.paths : ['']) {
          const ancestors = path.split('>').slice(0, -1)
          dependents.add(ancestors.at(-1) || (path ? '(direct)' : '(unknown)'))
          shared = shared === undefined ? ancestors.reverse() : shared.filter(name => ancestors.includes(name))
        }
      }
      const versions = new Set(rows.flatMap(row => row.locked))
      lines.push(`| ${repo} | ${[...versions].join(', ')} | ${[...dependents].join(', ')} |`)
    }
    if (first.lowestPatched) {
      lines.push('', '(a) This override crosses a major and needs testing.', '',
        '~~~yaml', `'${first.package}@${first.vulnerable}': '^${first.lowestPatched}' # ${ghsa}`, '~~~')
    } else lines.push('', 'There is no patched release.')
    const ignore = { id: ghsa, reason: '<fill in: why it is safe to ship>', expires }
    lines.push('', "(b) Add this entry to each affected repo's audit-ignore.json array.", '',
      '~~~json', JSON.stringify(ignore, null, 2), '~~~')
    const via = shared?.find(name => /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name))
    if (via) lines.push('', 'Fleet-wide option for audit-ignore-global.json:', '',
      '~~~json', JSON.stringify({ ...ignore, via }, null, 2), '~~~')
    lines.push('', 'Acceptance criteria', '- [ ] James picked (a) or (b)', "- [ ] the affected repos' audit is green")
    return { ghsa, card: { title, body: lines.join('\n'), window: 'Build', stage: 'backlog', type: 'code', labels: ['dependency'] } }
  })
}

/** Use the ledger's HTTP MCP endpoint and its list_cards / create_card operations. */
async function connect(url, token, request) {
  const endpoint = url.trim().replace(/\/+$/, '').replace(/\/mcp$/, '') + '/mcp'
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  let sequence = 0
  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++sequence
    const response = await request(endpoint, {
      method: 'POST', headers: { ...headers }, redirect: 'error', signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!response.ok) throw new Error('Ledger request failed')
    if (notification) return
    const session = response.headers.get('mcp-session-id')
    if (session) headers['mcp-session-id'] = session
    const messages = response.headers.get('content-type')?.includes('text/event-stream')
      ? (await response.text()).split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/)
        .filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')).filter(Boolean).map(JSON.parse)
      : [await response.json()]
    const result = messages.find(message => message.id === id)?.result
    if (!result || result.isError) throw new Error('Ledger rejected request')
    return result
  }
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'advisory-sweep', version: '1' } })
  headers['mcp-protocol-version'] = init.protocolVersion
  await rpc('notifications/initialized', {}, true)
  return async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args })
    return result.structuredContent ?? JSON.parse(result.content[0].text)
  }
}

export async function processCards(report, { cards, write }, env = process.env, request = fetch, print = console.log) {
  const planned = buildCards(report)
  const flagged = report.repos.flatMap(repo => repo.advisories).filter(row => row.decision === 'flag')
  for (const row of flagged) row.card = 'dry-run'
  const url = env.WORK_LEDGER_URL?.trim()
  const token = env.WORK_LEDGER_TOKEN?.trim()
  if (cards && (!url || !token)) throw new Error('--cards requires WORK_LEDGER_URL and WORK_LEDGER_TOKEN')
  if (!planned.length) return
  try {
    const call = cards && await connect(url, token, request)
    const listing = call && await call('list_cards', { window: 'Build', include_claimed: true, include_closed: false })
    const open = call ? listing.cards ?? listing : []
    for (const { ghsa, card } of planned) {
      const match = open.find(item => item.title.toLowerCase().includes(ghsa.toLowerCase()))
      let status = 'dry-run'
      if (match || (cards && write)) {
        const created = match || await call('create_card', card)
        const id = created.id ?? created.card?.id
        if (!/^W-\d+$/.test(id)) throw new Error('Invalid ledger card ID')
        status = match ? 'exists:' + id : id
      }
      for (const row of flagged.filter(row => row.ghsa === ghsa)) row.card = status
      print(`${status} ${card.title}`)
    }
  } catch {
    throw new Error('Build ledger card request failed. Check ledger access and rerun the sweep.')
  }
}
