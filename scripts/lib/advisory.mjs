// Registry release decisions use dependency-free SemVer comparisons.
function version(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(text)
  if (!match) throw new Error(`Unsupported version: ${text}`)
  return [...match.slice(1, 4).map(Number), match[4] ?? '']
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  if (a[3] === b[3]) return 0
  if (!a[3] || !b[3]) return a[3] ? -1 : 1
  const left = a[3].split('.')
  const right = b[3].split('.')
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i], y = right[i]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const numeric = /^\d+$/
    if (numeric.test(x) && numeric.test(y)) return Number(x) - Number(y)
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x) ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

function comparator(token) {
  const match = /^(<=|>=|<|>|=|~|\^)?v?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?((?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i.exec(token)
  if (!match) throw new Error(`Unsupported advisory comparator: ${token}`)
  const [, op = '', ...parts] = match
  const digits = parts.slice(0, 3)
  const partial = digits.findIndex(n => !n || /[x*]/i.test(n))
  const base = version(digits.map(n => Number(n) || 0).join('.') + parts[3])
  const upper = [...base]
  let bump = partial - 1
  if (op === '~') bump = partial === 1 ? 0 : 1
  if (op === '^') bump = digits.findIndex((n, i) => Number(n) || i === 2 || partial === i + 1)
  if (partial === 0) return () => !['>', '<'].includes(op)
  if (bump >= 0) {
    upper[bump]++
    upper.fill(0, bump + 1, 3)
    upper[3] = ''
  }
  return v => {
    const low = compare(v, base), high = compare(v, upper)
    if (op === '>') return partial < 0 ? low > 0 : high >= 0
    if (op === '>=') return low >= 0
    if (op === '<') return low < 0
    if (op === '<=') return partial < 0 ? low <= 0 : high < 0
    return bump >= 0 ? low >= 0 && high < 0 : low === 0
  }
}

function satisfies(v, range) {
  return range.split('||').some(branch => {
    const tokens = branch.trim().replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
      .replace(/([<>=~^]+)\s+/g, '$1').split(/\s+/).filter(Boolean)
    if (v[3] && !tokens.some(t => t.replace(/^[<>=~^v]+/, '').startsWith(v.slice(0, 3).join('.') + '-'))) return false
    return tokens.every(t => comparator(t)(v))
  })
}

/** Read the root pnpm release-age policy in minutes. */
export function releaseAge(yaml) {
  const value = /^minimumReleaseAge:[ \t]*([^#\r\n]*)/m.exec(yaml)?.[1].trim()
  if (value === undefined) return 1440
  if (!/^\d+$/.test(value)) throw new Error('Invalid minimumReleaseAge')
  return Number(value)
}

/** Restrict each disjunction to the affected compatibility band. */
function selector(range, v) {
  const [major, minor] = v
  const floor = major ? `${major}.0.0` : `0.${minor}.0`
  const ceiling = major ? `${major + 1}.0.0` : `0.${minor + 1}.0`
  return range.split('||').map(part => {
    let branch = part.trim()
    const fullBound = /^<=?\d+\.\d+\.\d+(?:-[\w.-]+)?$/
    const fullFloor = /^>=?\d+\.\d+\.\d+(?:-[\w.-]+)?$/
    if (!branch.split(/\s+/).some(t => fullFloor.test(t) && compare(version(t.replace(/^>=?/, '')), version(floor)) >= 0))
      branch = `>=${floor} ${branch}`
    if (!branch.split(/\s+/).some(t => fullBound.test(t) && (t === '<' + ceiling || compare(version(t.replace(/^<=?/, '')), version(ceiling)) < 0)))
      branch += ` <${ceiling}`
    return branch
  }).join(' || ')
}

/** Select the lowest published compatible fix before checking its age. */
export function decide(a, locked, registry, minutes, now) {
  const v = version(locked)
  const candidates = Object.keys(registry.versions).map(s => [s, version(s)])
    .filter(([, n]) => satisfies(n, '^' + locked) && satisfies(n, a.patched))
    .sort((x, y) => compare(x[1], y[1]))
  if (!candidates.length) return { decision: 'flag' }
  const fixVersion = candidates[0][0]
  const published = Date.parse(registry.time[fixVersion])
  if (!Number.isFinite(published)) throw new Error(`Missing publication time for ${a.package}@${fixVersion}`)
  if (now - published < minutes * 60000) return { decision: 'deferred', fixVersion }
  const key = a.package + '@' + selector(a.vulnerable, v)
  return { decision: 'fixed', fixVersion, overrideLine: `'${key}': '^${fixVersion}' # ${a.ghsa}` }
}

/** Edit scalar overrides while retaining untouched source bytes. */
export function editWorkspace(source, overrides) {
  const nl = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(nl)
  let root = lines.findIndex(s => /^overrides:/.test(s))
  if (root < 0) {
    if (lines.at(-1) === '') lines.pop()
    root = lines.push('overrides:') - 1
    lines.push('')
  }
  if (!/^overrides:\s*(?:#.*)?$/.test(lines[root])) throw new Error('Unsupported overrides block')
  let last = root, indent = '  '
  const entries = new Map()
  for (let i = root + 1; i < lines.length; i++) {
    if (/^\s*(?:#|$)/.test(lines[i])) continue
    if (/^\S/.test(lines[i])) break
    const m = /^( +)(?:'([^']+)'|"([^"]+)"|([^:'"][^:]*)):\s*(.*)$/.exec(lines[i])
    if (!m) throw new Error('Unsupported overrides entry')
    indent = m[1]
    entries.set(m[2] ?? m[3] ?? m[4], i)
    last = i
  }
  const additions = []
  for (const line of new Set(overrides)) {
    const key = /^'([^']+)'/.exec(line)[1]
    if (!entries.has(key)) additions.push(indent + line)
    else {
      const i = entries.get(key)
      const comment = /\s+#\s*(.*)$/.exec(lines[i])?.[1]
      lines[i] = indent + line + (comment && !line.includes(comment) ? ', ' + comment : '')
    }
  }
  lines.splice(last + 1, 0, ...additions)
  return lines.join(nl)
}

/** Match explicit mentions in open PRs from any author. */
export function existingPr(prs, id) {
  return prs.find(pr => (pr.title + '\n' + pr.body).toUpperCase().includes(id.toUpperCase()))?.url
}

function lockedVersions(lock) {
  const result = new Map()
  const block = /^packages:[^\n]*\n([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(lock)
  if (!block) throw new Error('Missing lockfile packages mapping')
  for (const line of block[1].split('\n')) {
    if (!/^  \S/.test(line) || /^  #/.test(line)) continue
    const match = /^  ['"]?(.+?)@(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)[^:]*:\s*/.exec(line)
    if (!match) throw new Error('Unsupported lockfile package: ' + line.trim())
    const [, name, locked] = match
    if (!result.has(name)) result.set(name, new Set())
    result.get(name).add(locked)
  }
  return result
}

/** Return a withholding reason if any verification gate fails. */
export function verify(files, untracked, remaining, before, after) {
  if (untracked.length || [...files].sort().join('\n') !== 'pnpm-lock.yaml\npnpm-workspace.yaml') return 'Unexpected changed or untracked files'
  if (remaining.length) return 'Still vulnerable: ' + remaining.join(', ')
  const old = lockedVersions(before)
  for (const [name, next] of lockedVersions(after)) {
    const previous = old.get(name)
    if (!previous) continue
    const major = v => v.split('.')[0]
    const previousMajors = new Set([...previous].map(major))
    const nextMajors = new Set([...next].map(major))
    if ([...nextMajors].some(n => !previousMajors.has(n)) ||
        [...previousMajors].some(n => !nextMajors.has(n))) return 'New major or removed major for ' + name
  }
}

/** Build the dependency PR title and body from verified findings. */
export function message(rows) {
  const packages = new Set(rows.map(a => a.package))
  const a = rows[0]
  const title = rows.length === 1 ? `fix(deps): override ${a.package} to ${a.fixVersion} for ${a.ghsa}`
    : `fix(deps): override ${packages.size} packages for moderate advisories`
  const body = rows.map(r => `- ${r.ghsa} (${r.severity}): ${r.package} ${r.locked.join(', ')} → ${r.fixVersion}\n  \`${r.overrideLine}\``).join('\n')
  return { title, body: body + '\n\nOnly pnpm-workspace.yaml and pnpm-lock.yaml change.' }
}

/** Group locked versions with the same remediation. */
export function decisions(advisory, registry, minutes, now) {
  const groups = new Map()
  for (const v of advisory.locked) {
    const decision = decide(advisory, v, registry, minutes, now)
    const key = JSON.stringify(decision)
    if (!groups.has(key)) groups.set(key, { ...advisory, ...decision, locked: [] })
    groups.get(key).locked.push(v)
  }
  return [...groups.values()]
}

/** Combine advisory IDs sharing an override key and reject incompatible values. */
export function combineOverrides(targets) {
  const lines = new Map()
  for (const a of targets) {
    const [entry] = a.overrideLine.split(' #')
    const key = entry.split("': ")[0]
    if (!lines.has(key)) lines.set(key, { entry, ids: new Set() })
    if (lines.get(key).entry !== entry) throw new Error('Conflicting override values for ' + key)
    lines.get(key).ids.add(a.ghsa)
  }
  return targets.map(a => {
    const { entry, ids } = lines.get(a.overrideLine.split("': ")[0])
    return { ...a, overrideLine: entry + ' # ' + [...ids].join(', ') }
  })
}
