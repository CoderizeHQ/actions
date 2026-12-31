// Compare SemVer precedence without build metadata.
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/
function parts(version) {
  const match = versionPattern.exec(version)
  if (!match) throw new Error(`Unsupported version: ${version}`)
  return match.slice(1, 4).map(Number)
}

function compare(a, b) {
  const right = parts(b)
  const core = parts(a).map((n, i) => n - right[i]).find(Boolean)
  if (core) return core
  const leftPre = versionPattern.exec(a)[4]?.split('.')
  const rightPre = versionPattern.exec(b)[4]?.split('.')
  if (!leftPre || !rightPre) return Number(!leftPre) - Number(!rightPre)
  for (let i = 0; i < Math.min(leftPre.length, rightPre.length); i++) {
    const x = leftPre[i]
    const y = rightPre[i]
    if (x === y) continue
    const numericX = /^\d+$/.test(x)
    const numericY = /^\d+$/.test(y)
    if (numericX && numericY) return BigInt(x) < BigInt(y) ? -1 : 1
    if (numericX !== numericY) return numericX ? -1 : 1
    return x < y ? -1 : 1
  }
  return leftPre.length - rightPre.length
}

function next(nums, index) {
  return nums.map((n, i) => i < index ? n : i === index ? n + 1 : 0).join('.')
}

/** Expand npm comparator sets into comparator bounds. */
function bounds(range) {
  return range.split('||').map(branch => {
    const terms = branch.trim().replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
      .replace(/([<>]=?|[~^=])\s+/g, '$1').split(/\s+/)
    return terms.flatMap(term => {
      if (!term || term === '*' || /^x$/i.test(term)) return []
      const match = /^([~^]|[<>]=?|=)?v?(\d+(?:\.(?:\d+|x|\*)){0,2})(-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i.exec(term)
      if (!match) throw new Error(`Unsupported range: ${range}`)
      const [, op = '=', raw, pre] = match
      const digits = raw.split('.').filter(n => /^\d+$/.test(n)).map(Number)
      const nums = [...digits, 0, 0].slice(0, 3)
      const low = nums.join('.') + (pre ?? '')
      const last = digits.length - 1
      const high = next(nums, last)
      if (op === '^' || op === '~') {
        const nonzero = nums.findIndex(Boolean)
        const index = op === '~' ? Math.min(1, last) : Math.min(last, nonzero < 0 ? 2 : nonzero)
        return [['>=', low], ['<', next(nums, index)]]
      }
      if (last < 2) {
        if (op === '=') return [['>=', low], ['<', high]]
        if (op === '>') return [['>=', high]]
        if (op === '<=') return [['<', high]]
      }
      return [[op, low]]
    })
  })
}

function accepts(version, terms) {
  // npm includes prereleases only when a comparator explicitly targets that core.
  const core = version.split('-')[0]
  if (versionPattern.exec(version)[4] && !terms.some(([, v]) => v.startsWith(core + '-'))) return false
  return terms.every(([op, bound]) => {
    const diff = compare(version, bound)
    return { '>': diff > 0, '>=': diff >= 0, '<': diff < 0, '<=': diff <= 0, '=': diff === 0 }[op]
  })
}

/** Read the workspace release-age policy in minutes. */
export function releaseAge(yaml) {
  const value = /^minimumReleaseAge:\s*([^#\r\n]*)/m.exec(yaml)
  if (!value) return 1440
  if (!/^\d+$/.test(value[1].trim())) throw new Error('Invalid minimumReleaseAge')
  return Number(value[1])
}

/** Decide one vulnerable locked version using registry metadata and a fixed clock. */
export function decide(advisory, version, registry, age, now) {
  const nums = parts(version)
  const floor = next(nums, nums[0] ? 0 : 1)
  const lower = nums[0] ? `${nums[0]}.0.0` : `0.${nums[1]}.0`
  const patched = advisory.patched && bounds(advisory.patched)
  const caret = bounds(`^${version}`)[0]
  const fixVersion = Object.keys(registry.versions).filter(v => versionPattern.test(v)
    && accepts(v, caret) && patched?.some(set => accepts(v, set))).sort(compare)[0]
  if (!fixVersion) {
    const lowestPatched = patched && Object.keys(registry.versions).filter(v => versionPattern.test(v)
      && patched.some(set => accepts(v, set))).sort(compare)[0]
    return { decision: 'flag', lowestPatched }
  }
  const published = Date.parse(registry.time?.[fixVersion])
  if (!Number.isFinite(published)) throw new Error(`Missing publication date for ${advisory.package}@${fixVersion}`)
  if (now - published < age * 60000) return { decision: 'deferred', fixVersion }
  const selector = advisory.vulnerable.split('||').map(branch => {
    const terms = bounds(branch)[0]
    const hasLower = terms.some(([op, v]) => ['=', '>', '>='].includes(op) && compare(v, lower) >= 0)
    const hasUpper = terms.some(([op, v]) => ['=', '<', '<='].includes(op) && (compare(v, floor) < 0 || op === '<' && compare(v, floor) === 0))
    return [hasLower ? '' : `>=${lower}`, branch.trim(), hasUpper ? '' : `<${floor}`].filter(Boolean).join(' ')
  }).join(' || ')
  return { decision: 'fixed', fixVersion, key: `${advisory.package}@${selector}` }
}

/** Extract package and upper bound from a key like 'pkg@>=1.2.0 <1.3.0'. */
function parseKey(key) {
  const match = /^([^@]+)@(.+)$/.exec(key)
  if (!match) throw new Error(`Invalid key: ${key}`)
  const [, pkg, selector] = match
  // Find the upper bound version from the selector (e.g., <8.23.4)
  let upperVersion = null
  for (const part of selector.split(' ')) {
    const m = /^<(\d+\.\d+\.\d+)$/.exec(part)
    if (m) {
      upperVersion = m[1]
      break
    }
  }
  const major = upperVersion ? upperVersion.split('.')[0] : '0'
  return { pkg, major, upperVersion }
}

/** Combine overrides for same package and major version, using the highest fix version. */
export function overrides(rows) {
  const groups = new Map()
  for (const row of rows) {
    const { pkg, major } = parseKey(row.key)
    const groupKey = `${pkg}@v${major}`
    const group = groups.get(groupKey) ?? []
    group.push(row)
    groups.set(groupKey, group)
  }
  const lines = []
  for (const group of groups.values()) {
    // Sort by fix version descending to get the highest first
    const sorted = [...group].sort((a, b) => compare(b.fixVersion, a.fixVersion))
    // Find the highest non-deferred version
    const best = sorted.find(r => r.decision === 'fixed') ?? sorted[0]
    // Find the highest advisory upper bound from the group
    const highestUpperVersion = group.map(r => parseKey(r.key).upperVersion).sort(compare).pop()
    // Extract the lower bound from any row's key
    const firstKey = group[0].key
    const match = /^([^@]+)@(.+)$/.exec(firstKey)
    if (!match) throw new Error(`Invalid key: ${firstKey}`)
    const [, , selector] = match
    const lowerMatch = />=?(\d+\.\d+\.\d+)/.exec(selector)
    const lowerVersion = lowerMatch ? lowerMatch[1] : '0.0.0'
    // Upper bound: the highest advisory's upper bound (preserved from vulnerable range)
    const mergedSelector = `${group[0].package}@>=${lowerVersion} <${highestUpperVersion}`
    const ids = [...new Set(group.map(row => row.ghsa))].sort().join(', ')
    const line = `'${mergedSelector}': '^${best.fixVersion}' # ${ids}`
    lines.push({ key: best.key, line })
  }
  // Sort lines by the key for deterministic output
  lines.sort((a, b) => a.key.localeCompare(b.key))
  return lines.map(({ key, line }) => ({ key, line }))
}

/** Edit only scalar entries of the top-level overrides map. */
export function editWorkspace(yaml, entries) {
  const eol = yaml.includes('\r\n') ? '\r\n' : '\n'
  const lines = yaml.split(eol)
  if (lines.at(-1) === '') lines.pop()
  let start = lines.findIndex(line => /^overrides\s*:/.test(line))
  if (start < 0) {
    start = lines.length
    lines.push('overrides:')
  }
  if (!/^overrides:\s*(?:#.*)?$/.test(lines[start])) throw new Error('Unsupported overrides block')
  let last = start
  let indent = '  '
  const indexes = new Map()
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*(?:#|$)/.test(lines[i])) continue
    if (/^\S/.test(lines[i])) break
    const match = /^( +)(?:'([^']+)'|"([^"]+)"|([^:]+?)):\s+/.exec(lines[i])
    if (!match) throw new Error('Unsupported override entry')
    indent = match[1]
    indexes.set(match[2] ?? match[3] ?? match[4], i)
    last = i
  }
  for (const { key, line } of entries) {
    if (indexes.has(key)) {
      const i = indexes.get(key)
      const comment = /\s+#\s*(.*)$/.exec(lines[i])?.[1]
      lines[i] = indent + line + (comment && !line.includes(comment) ? `; ${comment}` : '')
    } else lines.splice(++last, 0, indent + line)
  }
  return lines.join(eol) + (!yaml || yaml.endsWith('\n') ? eol : '')
}

/** Index all package keys, including sections in multi-document pnpm lockfiles. */
function majors(lock) {
  const result = new Map()
  let packages = false
  for (const line of lock.split(/\r?\n/)) {
    if (/^\S/.test(line)) packages = /^packages:\s*$/.test(line)
    else if (packages && /^  \S/.test(line)) {
      const match = /^  ['"]?(.+)@(\d+)\.\d+\.\d+[^:]*:\s*(?:\{\})?\s*$/.exec(line)
      if (!match) throw new Error(`Unsupported lockfile key: ${line}`)
      const set = result.get(match[1]) ?? new Set()
      set.add(match[2])
      result.set(match[1], set)
    }
  }
  if (!result.size) throw new Error('No package versions in lockfile')
  return result
}

export function verify(files, untracked, remaining, before, after) {
  if (untracked || [...files].sort().join('\n') !== 'pnpm-lock.yaml\npnpm-workspace.yaml') return 'Unexpected changed or untracked files'
  if (remaining.length) return `Still failing audit: ${remaining.join(', ')}`
  const old = majors(before)
  for (const [name, versions] of majors(after)) {
    if (old.has(name) && [...versions].some(v => !old.get(name).has(v))) return `New major for ${name}`
  }
}

export function existingPr(prs, ghsa) {
  return prs.find(pr => (pr.title + '\n' + pr.body).toLowerCase().includes(ghsa.toLowerCase()))
}

export function pullRequest(rows) {
  const first = rows[0]
  const count = new Set(rows.map(row => row.package)).size
  const title = rows.length === 1 ? `fix(deps): override ${first.package} to ${first.fixVersion} for ${first.ghsa}`
    : `fix(deps): override ${count} ${count === 1 ? 'package' : 'packages'} for moderate advisories`
  const body = rows.map(r => `- ${r.ghsa} (${r.severity}): ${r.package} ${r.locked.join(', ')} → ${r.fixVersion}\n  \`${r.overrideLine}\``).join('\n')
  return { title, body: body + '\n\nOnly pnpm-workspace.yaml and pnpm-lock.yaml change.' }
}
