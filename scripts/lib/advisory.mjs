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

/** Extract the major version from a version string. */
function majorVersion(version) {
  const parts = version.split('.')
  return parts[0] || '0'
}

/** Parse the package name and major from a selector like 'ws @>=8.0.0 <8.23.2'. */
function parseSelector(selector) {
  const trimmed = selector.trim()
  const match = /^([^@]+)@(.+)$/.exec(trimmed)
  if (!match) return { package: trimmed, major: '0' }
  const [, pkg, range] = match
  // Find the highest version mentioned in the range
  const versionPattern = /\d+\.\d+\.\d+/
  const versions = range.match(versionPattern) || []
  // The highest version determines the major
  const major = versions.length ? majorVersion(versions[versions.length - 1]) : '0'
  return { package: pkg, major }
}

/** Combine identical overrides and annotate each report entry with its rendered line. */
export function overrides(rows) {
  // Group by package + major (not full selector)
  const groups = new Map()
  for (const row of rows) {
    const { package: pkg, major } = parseSelector(row.key)
    const mkey = `${pkg}@>=${major}.0.0`
    const group = groups.get(mkey) ?? { rows: [], fixVersions: [] }
    group.rows.push(row)
    if (row.fixVersion) group.fixVersions.push(row.fixVersion)
    groups.set(mkey, group)
  }

  const lines = []
  for (const [mkey, group] of groups) {
    // Sort versions descending
    const sortedVersions = group.fixVersions.sort((a, b) => {
      const numsA = a.split('.').map(Number)
      const numsB = b.split('.').map(Number)
      for (let i = 0; i < 3; i++) {
        if (numsA[i] !== numsB[i]) return numsB[i] - numsA[i]
      }
      return 0
    })
    // Pick the highest version as the fix target
    const fixVersion = sortedVersions[0]
    // Collect all unique GHSA IDs from all rows in the group (not just those with highest fix)
    const ids = [...new Set(group.rows.map(row => row.ghsa))].sort().join(', ')
    // Build new selector: use highest fix version as upper bound
    const parts = fixVersion.split('.').map(Number)
    const upperMajor = parts[0]
    const upperMinor = parts[1]
    const upperPatch = parts[2]
    // Selector uses the highest fix version as the upper bound directly (not incremented)
    // The <X.Y.Z means less than X.Y.Z, which is correct for the advisory range
    // Lower bound is >=X.0.0 where X is the major
    const selector = `${group.rows[0].key.split('@')[0]}@>=${upperMajor}.0.0 <${upperMajor}.${upperMinor}.${upperPatch}`
    const line = `'${selector}': '^${fixVersion}' # ${ids}`
    lines.push({ key: selector, line })
    // Attach the override line to all rows in this group
    for (const row of group.rows) {
      row.overrideLine = line
    }
  }

  return lines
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
