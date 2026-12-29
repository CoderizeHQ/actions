// The weekly dependency-only release (plan, Phase 3 "Dependency-only releases", D10). It fixes one commit (main's
// head when the run started) and checks every commit since the last version release up to it. Each must be the
// squash merge of a PR that:
// - Renovate's App opened (checked by user ID) from a renovate/** branch, with only Renovate's verified commits;
// - changed only pnpm-lock.yaml (Renovate's update-lockfile strategy), and for a pnpm update also package.json's
//   `packageManager` line, to a minor or patch pnpm, with every other key unchanged;
// - moved every package that changed version within its minor or patch line, from the npm registry only;
// - passed every check on its last commit (ci-site's lockfile checks among them).
// Only the site's direct dependencies (the lockfile's importers, at the merge) are held to that minor-or-patch line.
// A transitive package, one the site gets only through another, may also move up a 0.x minor or to a prerelease,
// within its major, but only inside a PR that moves at least one direct package and keeps every direct one to minor or
// patch, with every check passed (B247, James 2026-12-15: astro 7.5.0's own @astrojs/internal-helpers 0.14.0 and
// @emnapi/core 2.0.0-beta.3 blocked ~25 sites). Any other PR that moves no direct package is held to the strict rule
// throughout; which it is comes from the diff, not the branch name. A transitive package may still never move a major,
// go from 0.x to 1.x, go down, or come from anywhere but the registry. A lockfile that can't be read or parsed makes
// every package direct.
// Renovate's weekly lock file maintenance is the one exception (W-4587, James 2026-12-29: this week's held 31 sites on
// transitive majors such as hookified 2.2.0 → 3.3.1 and on its pending stability status). It is the same rule as
// merge-renovate's lock-file kind (scripts/mergeRenovate.mjs, actions #147), and is recognised the same way, from
// scripts/lib/renovate.mjs: the exact title "chore(deps): lock file maintenance", the branch
// renovate/lock-file-maintenance, and Renovate's one-row table "lockFileMaintenance | All locks refreshed". When it also
// changed pnpm-lock.yaml alone (no package.json, no pnpm-workspace.yaml, nothing else), no direct dependency's range
// moved, so every version it picked is one package.json already allowed: a version move of any size passes, though each
// package must still come from the npm registry at a release or prerelease version. Its renovate/stability-days status
// is not required either, since Renovate never clears it there; the release-age wait comes from pnpm, whose
// minimumReleaseAge (24 hours by default) never picks a younger version when Renovate rebuilds the lockfile. The `sites`
// ruleset's checks, ci / ci-site and axe / axe, must have run on its last commit as GitHub Actions jobs and succeeded,
// as merge-renovate requires (skipped or neutral is not enough; the wrapper jobs ci and axe may skip), and every other
// check and commit status there must still pass, with every status read. A PR whose title names lock file maintenance,
// or that comes from its branch, but misses any of those parts (another branch, an inexact title, no row, any other file
// changed) is held outright: it is never judged as an ordinary Renovate update. For every PR, a commit status GitHub
// couldn't show holds the release rather than reading as none.
// The one other commit allowed is platform's own file sync: a commit the platform App wrote straight to main through
// GitHub's API (signed by GitHub as web-flow) that touches only CODEOWNERS, renovate.json or merge-renovate.yml, which
// change neither the build nor the release. Only bypass actors on the `sites` ruleset can write to main without a PR,
// and platform writes its files there (platform tofu/sites.tf), so without this one sync would block every later
// dependency-only release. merge-renovate.yml is the one workflow allowed (W-4570, James 2026-12-29; platform #613 added
// it on 2026-12-23 and held 33 sites' releases): it changes neither what is built nor how it's built or released, and
// only merges Renovate's PRs, each of which is still judged by the Renovate rules above when it is released. A sync of
// any other workflow (deploy-preview.yml, release.yml or anything else under .github/workflows/) still leaves the next
// release for James.
// A PR that isn't Renovate's is allowed too when it cannot change the built site (B241, after the fleet's 2026-12-14
// make-image cleanup blocked every site's dependency releases): squash-merged into main, every check on its last commit
// passed, and every file it touches is build-inert (inertPrProblems): Markdown docs or tests outside src/ and public/,
// scripts/ files it deletes, and a package.json change that only removes scripts no install or build runs, or drops
// from a script the test globs whose files it deletes (B265: the same cleanup's `test` lost `scripts/*.test.js`). A Renovate
// PR is judged only by the Renovate rules above, never by these. A gap without a Renovate PR publishes nothing.
// Anything else in the gap leaves the release for James.
//
// The gap starts at the last version tag's release, not the last dependency run. Version tags can only be cut by
// the release App, while anyone with workflow access can create a deployment record, so the last tag is the safe
// starting point; re-checking PRs an earlier dependency run already took costs nothing.

import { isDeepStrictEqual } from 'node:util'

import { gh, ghAll, ghFind } from '../scripts/lib/github.mjs'
import { LOCKFILE_BRANCH, SITE_REQUIRED, STABILITY, TITLE_LOCKFILE, lockfileProblem } from '../scripts/lib/renovate.mjs'
import { isPlainRelativeDir } from '../scripts/lockfileCheck.mjs'
import { RELEASE_BOT_ID } from './releaseCheck.mjs'

export const RENOVATE_ID = 357122915 // coderizehq-renovate[bot]: CoderizeHQ's self-hosted Renovate App (5775623)
export const PLATFORM_ID = 356706027 // coderizehq-platform[bot]: platform's App, which writes the files below
export const WEB_FLOW_ID = 19864447 // web-flow: GitHub's committer, and signer, for commits an App makes through the API

// The files platform writes into every site repo (CoderizeHQ/platform tofu/sites.tf, local.site_files) that change
// neither what is built, nor how it's built or released. Keep this in step with platform's local.site_files: a file
// added there and not here holds every site's dependency-only release until it is (W-4570). merge-renovate.yml is the
// one workflow here (W-4570, James 2026-12-29): it builds nothing and releases nothing, and only merges Renovate's PRs,
// each of which is still judged by the Renovate rules when it is released, so a sync of it changes neither what is
// built nor how it's built or released. The other workflows platform syncs are left out on purpose: deploy-preview.yml
// decides how a commit's stored build is made, release.yml how it is released, and rebuild.yml and refresh.yml build
// and publish the site themselves, so after a sync of any of them the next release goes live only with James's
// approval. A file that is part of the build or release (NEVER_EXEMPT) is refused even if it is ever added here.
export const PLATFORM_FILES = new Set(['.github/CODEOWNERS', 'renovate.json', '.github/workflows/merge-renovate.yml'])
// Every workflow but exactly .github/workflows/merge-renovate.yml stays refused, whatever PLATFORM_FILES says.
const NEVER_EXEMPT =
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|astro\.config\.[a-z]+|\.github\/workflows\/(?!merge-renovate\.yml$).*|src\/.*|public\/.*)$/

/**
 * Why a commit that isn't a PR merge is not platform's file sync, or [] when it is one.
 * @param {{ pusherId: number | null, authorId: number | null, committerId: number | null, verified: boolean, parents: number,
 *   files: { name: string, status: string, previous?: string | null }[], filesComplete: boolean } | null | undefined} c
 * @returns {string[]}
 */
export function platformSyncProblems(c) {
  if (!c) return ['its details could not be read']
  const problems = []
  if (c.pusherId !== PLATFORM_ID) problems.push("GitHub doesn't record the platform App pushing it to main")
  if (c.authorId !== PLATFORM_ID) problems.push('it was not written by the platform App')
  if (c.committerId !== WEB_FLOW_ID || !c.verified) problems.push('it is not a commit GitHub made and signed for an App')
  if (c.parents !== 1) problems.push('it is a merge commit')
  if (!c.filesComplete || c.files.length === 0) problems.push('its files could not all be listed')
  for (const f of c.files) {
    if (NEVER_EXEMPT.test(f.name) || !PLATFORM_FILES.has(f.name)) problems.push(`it changes ${f.name}, which only James may release`)
    // Platform writes files in place; a rename could carry a build input in under a synced file's name.
    if (f.status === 'renamed' || f.previous) problems.push(`it renames ${f.previous ?? 'a file'} to ${f.name}`)
  }
  return problems
}

const PNPM = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha(?:256|512)\.[0-9a-f]+)?$/

/** Whether plain version `to` is later than `from`. */
function isNewer(from, to) {
  const a = from.split('.').map(Number)
  const b = to.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] > a[i]
  return false
}

/**
 * Why a Renovate PR's package.json change is more than a pnpm minor or patch update in `packageManager`, or [].
 * @param {string | null | undefined} before package.json at the squash merge's parent
 * @param {string | null | undefined} after package.json at the squash merge commit
 * @returns {string[]}
 */
export function packageManagerProblems(before, after) {
  let a
  let b
  try {
    a = JSON.parse(before)
    b = JSON.parse(after)
  } catch {
    return ['package.json could not be read before and after']
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return ['package.json could not be read before and after']
  const { packageManager: from, ...restA } = a
  const { packageManager: to, ...restB } = b
  const problems = []
  if (!isDeepStrictEqual(restA, restB)) problems.push('package.json changed more than packageManager')
  const f = PNPM.exec(from ?? '')
  const t = PNPM.exec(to ?? '')
  if (!f || !t) problems.push(`packageManager ${from} → ${to} is not a pnpm release`)
  else if (!isMinorOrPatch(f[1], t[1]) || !isNewer(f[1], t[1])) problems.push(`packageManager ${from} → ${to} is not a minor or patch update`)
  return problems
}

// Where a site's build reads its inputs, at any depth, so a monorepo's apps/web/src/ counts as much as src/.
const BUILD_DIR = /(?:^|\/)(?:src|public)\//
const DOC = /\.md$/
const TEST = /(?:^|\/)[^/]+\.test\.(?:js|mjs|cjs|jsx|ts|tsx)$|^tests?\//
// Scripts pnpm runs itself on install, or that a build runs around `build`; a pre/post key of any other script is
// refused too, as pnpm can run it with that script.
const HOOKS = new Set(['build', 'prebuild', 'postbuild', 'install', 'preinstall', 'postinstall', 'prepare', 'prepack', 'postpack', 'pnpm:devPreinstall'])

// A test-file glob a script may lose (B265): a plain relative path whose last part ends .test.<ext>, `*` and `?` only.
const TEST_GLOB = /^(?:[\w.*?-]+\/)*[\w.*?-]*\.test\.(?:js|mjs|cjs|jsx|ts|tsx)$/

/** `*` and `?` within one path part, as node --test and the shell expand them; nothing else is special. */
function globMatches(glob, path) {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')
  return new RegExp(`^${re}$`).test(path)
}

/**
 * Whether script `key` changed from `from` to `to` only by dropping test-file globs whose every file this PR deleted
 * (B265: the 2026-12-14 make-image cleanup took `scripts/*.test.js` out of `test` with makeImage.test.js). The rest of
 * the command stays word for word, in order. A glob that still matches a file the PR adds or keeps changing is refused,
 * and so is a script any install or build hook names, since running it could then change the build.
 */
function onlyDropsDeletedTests(key, from, to, files, scripts) {
  if (typeof from !== 'string' || typeof to !== 'string') return false
  if (Object.entries(scripts).some(([k, v]) => HOOKS.has(k) && typeof v === 'string' && v.split(/\s+/).includes(key))) return false
  const a = from.trim().split(/\s+/)
  const b = to.trim().split(/\s+/)
  const dropped = []
  let j = 0
  for (const word of a) {
    if (j < b.length && b[j] === word) j++
    else dropped.push(word)
  }
  if (j !== b.length || dropped.length === 0) return false
  return dropped.every(
    (glob) =>
      TEST_GLOB.test(glob) &&
      !BUILD_DIR.test(glob) &&
      files.some((f) => f.status === 'removed' && globMatches(glob, f.name)) &&
      !files.some((f) => f.status !== 'removed' && globMatches(glob, f.name)),
  )
}

/**
 * Why a package.json change is more than removing scripts that neither install nor build runs, or dropping test globs
 * whose files the PR deleted from one (onlyDropsDeletedTests), or [].
 */
function scriptRemovalProblems(before, after, files = []) {
  let a
  let b
  try {
    a = JSON.parse(before)
    b = JSON.parse(after)
  } catch {
    return ['its package.json could not be read before and after']
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return ['its package.json could not be read before and after']
  const { scripts: from = {}, ...restA } = a
  const { scripts: to = {}, ...restB } = b
  if (!from || !to || typeof from !== 'object' || typeof to !== 'object' || Array.isArray(from) || Array.isArray(to)) {
    return ['its package.json scripts could not be read before and after']
  }
  const problems = []
  if (!isDeepStrictEqual(restA, restB)) problems.push('changes package.json beyond removing scripts')
  for (const [key, value] of Object.entries(to)) {
    if (!Object.hasOwn(from, key)) problems.push(`adds the package.json script ${key}`)
    else if (isDeepStrictEqual(from[key], value)) continue
    else if (HOOKS.has(key) || /^(?:pre|post)/.test(key) || !onlyDropsDeletedTests(key, from[key], value, files, to)) {
      problems.push(`changes the package.json script ${key}`)
    }
  }
  for (const key of Object.keys(from)) {
    if (Object.hasOwn(to, key)) continue
    const hooked = /^(?:pre|post)(.+)$/.exec(key)?.[1]
    if (HOOKS.has(key) || (hooked && Object.hasOwn(from, hooked))) problems.push(`removes the package.json script ${key}, which could change the build`)
  }
  return problems
}

/**
 * Why a merged PR that isn't Renovate's could change the built site, or [] when every file it touches is build-inert:
 * - Markdown docs, not under src/ or public/ (at any depth), where Astro could build them into pages;
 * - tests (`*.test.{js,mjs,cjs,jsx,ts,tsx}`, or anything under a top-level test/ or tests/), not under src/ or public/,
 *   where the build could import them;
 * - files under scripts/ that it deletes: a script it adds or changes could run in the build;
 * - package.json, when the only change is removing scripts that neither install nor build runs, or dropping from a
 *   script test globs whose every file the PR deletes (B265).
 * Anything else, every NEVER_EXEMPT path but package.json, and any rename are refused.
 * @param {Pick<Pr, 'files' | 'packageJson'>} pr
 * @returns {string[]}
 */
export function inertPrProblems(pr) {
  if (!pr.files?.length) return ['its files could not be listed']
  const problems = []
  for (const f of pr.files) {
    // A rename could carry a build input in under an inert name.
    if (f.status === 'renamed' || f.previous) {
      problems.push(`renames ${f.previous ?? 'a file'} to ${f.name}`)
      continue
    }
    if (f.name === 'package.json') {
      if (f.status !== 'modified' || !pr.packageJson) problems.push('changes package.json, which could change the build')
      else problems.push(...scriptRemovalProblems(pr.packageJson.before, pr.packageJson.after, pr.files))
      continue
    }
    const inert =
      !NEVER_EXEMPT.test(f.name) &&
      !BUILD_DIR.test(f.name) &&
      (DOC.test(f.name) || TEST.test(f.name) || (f.name.startsWith('scripts/') && f.status === 'removed'))
    if (!inert) problems.push(`changes ${f.name}, which could change the build`)
  }
  return problems
}

const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
/** GitHub Actions' App, which runs the `sites` ruleset's checks. */
const ACTIONS_APP = 'github-actions'
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

/** Same major, and for 0.x the same minor too (what a caret range allows). */
export function isMinorOrPatch(from, to) {
  const a = SEMVER.exec(from)
  const b = SEMVER.exec(to)
  if (!a || !b) return false
  if (a[1] !== b[1]) return false
  return a[1] !== '0' || a[2] === b[2]
}

// A release or prerelease version (no build metadata): 1.2.3, 2.0.0-beta.3.
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

/** Semver precedence of two VERSIONs: negative when `a` is earlier, 0 when equal, positive when later. */
function compareVersions(a, b) {
  const x = VERSION.exec(a)
  const y = VERSION.exec(b)
  for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return Number(x[i]) - Number(y[i])
  // A release is later than its own prereleases; prereleases compare field by field, numbers below words.
  if (!x[4] || !y[4]) return (x[4] ? -1 : 0) + (y[4] ? 1 : 0)
  const p = x[4].split('.')
  const q = y[4].split('.')
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue
    const [m, n] = [/^\d+$/.test(p[i]), /^\d+$/.test(q[i])]
    if (m && n) return Number(p[i]) - Number(q[i])
    if (m !== n) return m ? -1 : 1
    return p[i] < q[i] ? -1 : 1
  }
  return p.length - q.length
}

/**
 * What a transitive package may do beyond isMinorOrPatch (B247): move up within its major, so a 0.x minor
 * (0.13.3 → 0.14.0) or a prerelease (1.2.3 → 1.3.0-beta.1). Never a major, 0.x → 1.x, or down.
 */
export function isTransitiveUpgrade(from, to) {
  const a = VERSION.exec(from)
  const b = VERSION.exec(to)
  if (!a || !b || a[1] !== b[1]) return false
  return compareVersions(from, to) < 0
}

// The importer sections whose packages a site depends on itself. configDependencies and packageManagerDependencies
// (pnpm itself, in pnpm 11+'s env document) count as direct too: stricter, and they run at install.
const DIRECT_SECTIONS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'configDependencies', 'packageManagerDependencies'])
// A dependency's name in an importer section, six spaces in: astro:   '@astrojs/sitemap':
const DIRECT_NAME = /^ {6}(['"]?)((?:@[^/@\s'"]+\/)?[^@\s'":/]+)\1:\s*$/

/**
 * The names of a site's direct dependencies: every package under an importer's dependency sections in pnpm-lock.yaml
 * v9, across every YAML document in it (pnpm 11+ writes an env document with its own importers first). Null, meaning
 * treat everything as direct, when the lockfile is missing, has no importers or no dependencies in them, or a line in a
 * dependency section isn't a plain name.
 * @param {string | null | undefined} lockfile
 * @returns {Set<string> | null}
 */
export function directDependencies(lockfile) {
  if (typeof lockfile !== 'string') return null
  const direct = new Set()
  let importers = false
  let section = false
  for (const line of lockfile.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const indent = /^ */.exec(line)[0].length
    if (indent === 0) {
      // A top-level key, or a new YAML document (---).
      importers = /^importers:\s*$/.test(line)
      section = false
    } else if (!importers || indent > 6) continue
    else if (indent === 2) section = false // an importer's path: '.', apps/web
    else if (indent === 4) section = DIRECT_SECTIONS.has(/^ {4}(\w+):\s*$/.exec(line)?.[1])
    else if (indent === 6 && section) {
      const name = DIRECT_NAME.exec(line)?.[2]
      if (!name) return null
      direct.add(name)
    } else if (indent !== 6) return null
  }
  return direct.size > 0 ? direct : null
}

// A package key in pnpm-lock.yaml v9's packages: or snapshots: section, two spaces in:
//   '@scope/name@1.2.3':   name@1.2.3:   name@1.2.3(peer@4.5.6):
const KEY = /^([+-]) {2}'?((?:@[^/@\s']+\/)?[^@\s'(]+)@([^('\s:]+)(?:\([^']*\))?'?:\s*$/

// An injected workspace package (injectWorkspacePackages) that pnpm couldn't deduplicate back to a link: the repo's own
// folder, not a download. ci-site's lockfile check, which every PR here must have passed, confirms the folder is one of
// the workspace's own packages; this only keeps the form to a plain relative folder. Its `name@file:<dir>` key never
// matches KEY, so it isn't counted as a version move either.
const WORKSPACE_DIRECTORY = /^\+\s+resolution: \{directory: ([^,{}\s]+), type: directory\}\s*$/

/** Whether a lockfile diff line adds a resolution that is not a registry download (an injected workspace folder apart). */
function isForeignResolution(line) {
  if (!/^\+\s+resolution: \{(?!integrity:)/.test(line)) return false
  const dir = WORKSPACE_DIRECTORY.exec(line)?.[1]
  return !(dir && isPlainRelativeDir(dir))
}

/**
 * Reads the package versions a pnpm-lock.yaml diff adds and removes. Packages in `direct` keep to plain minor or patch
 * releases. When the diff moves a direct package and every direct one keeps to that, any other is transitive and may
 * also make an isTransitiveUpgrade. Without `direct`, or without such a direct move, every package is strict.
 * With `versions: false` (lock file maintenance, W-4587) a move of any size passes: only the registry rule and a
 * release or prerelease version are still required.
 * @param {string | undefined} patch the PR file's patch from GitHub
 * @param {Set<string> | null} [direct] the site's direct dependencies (directDependencies)
 * @param {{ versions?: boolean }} [options]
 * @returns {{ problems: string[], bumps: { name: string, from: string[], to: string }[] }}
 */
export function lockfileChanges(patch, direct = null, { versions = true } = {}) {
  if (!patch) return { problems: ['the lockfile diff is too large for GitHub to show, so it cannot be checked'], bumps: [] }
  const problems = []
  const removed = new Map()
  const added = new Map()
  for (const line of patch.split('\n')) {
    if (isForeignResolution(line)) problems.push(`a package not from the npm registry: ${line.slice(1).trim()}`)
    const m = KEY.exec(line)
    if (!m) continue
    const [, sign, name, version] = m
    const into = sign === '+' ? added : removed
    if (!into.has(name)) into.set(name, new Set())
    into.get(name).add(version)
  }
  if (!versions) {
    const bumps = []
    for (const [name, tos] of added) {
      const before = removed.get(name)
      for (const to of tos) {
        if (!VERSION.test(to)) problems.push(`${name}@${to} is not a release or prerelease version`)
        else if (before && !before.has(to)) bumps.push({ name, from: [...before], to })
      }
    }
    return { problems, bumps }
  }
  // B247's leeway is for the packages a direct update brings along: only when the diff moves at least one direct
  // package and every direct version passes the strict rule. A diff that moves no direct package or a direct one too
  // far stays strict throughout (Renovate's lock file maintenance never gets here: it is read with versions: false).
  const strictOk = (name, to) => {
    const before = removed.get(name)
    return SEMVER.test(to) && (!before || before.has(to) || [...before].some((f) => isMinorOrPatch(f, to)))
  }
  const directAdded = direct ? [...added].filter(([name]) => direct.has(name)) : []
  const leeway =
    directAdded.some(([name, versions]) => removed.has(name) && [...versions].some((to) => !removed.get(name).has(to))) &&
    directAdded.every(([name, versions]) => [...versions].every((to) => strictOk(name, to)))
  const bumps = []
  for (const [name, versions] of added) {
    const before = removed.get(name)
    const strict = !leeway || direct.has(name)
    for (const to of versions) {
      if (strict && !SEMVER.test(to)) {
        problems.push(`${name}@${to} is not a plain release version`)
        continue
      }
      if (!strict && !VERSION.test(to)) {
        problems.push(`transitive ${name}@${to} is not a release or prerelease version`)
        continue
      }
      if (!before || before.has(to)) continue // a new package, or only its peer suffix changed
      const from = [...before]
      if (from.some((f) => isMinorOrPatch(f, to) || (!strict && isTransitiveUpgrade(f, to)))) bumps.push({ name, from, to })
      else if (strict) problems.push(`${name} ${from.join(', ')} → ${to} is not a minor or patch update`)
      else problems.push(`transitive ${name} ${from.join(', ')} → ${to} is not a minor or patch update, nor an upgrade within its major`)
    }
  }
  return { problems, bumps }
}

/**
 * Why a merged PR isn't Renovate's weekly lock file maintenance as merge-renovate reads one (W-4587), or [] when it is:
 * the exact title, from renovate/lock-file-maintenance, with Renovate's one-row table, changing pnpm-lock.yaml alone.
 * Who opened it and whose commits it has are checked by decideDependencyRun's Renovate rules, as for any Renovate PR.
 * @param {Pick<Pr, 'title' | 'body' | 'headRef' | 'files'>} pr
 * @returns {string[]}
 */
export function maintenanceProblems(pr) {
  const problems = []
  if (!TITLE_LOCKFILE.test(pr.title ?? '')) problems.push(`its title isn't exactly "chore(deps): lock file maintenance"`)
  if (pr.headRef !== LOCKFILE_BRANCH) problems.push(`it is from ${pr.headRef}, not ${LOCKFILE_BRANCH}`)
  const body = lockfileProblem(pr.body)
  if (body) problems.push(body)
  const files = pr.files ?? []
  const lockOnly = files.length === 1 && files[0].name === 'pnpm-lock.yaml' && files[0].status === 'modified' && !files[0].previous
  if (!lockOnly) problems.push('it changes more than pnpm-lock.yaml, or adds or renames it')
  return problems
}

/** Whether a merged PR is Renovate's weekly lock file maintenance as merge-renovate reads one (maintenanceProblems). */
export const isLockfileMaintenance = (pr) => maintenanceProblems(pr).length === 0

/**
 * Whether a PR presents itself as lock file maintenance: a title naming it, in any form, or its branch. Such a PR that
 * isn't exactly Renovate's (maintenanceProblems) holds outright, rather than being judged as an ordinary update.
 * @param {Pick<Pr, 'title' | 'headRef'>} pr
 */
export const claimsMaintenance = (pr) => /lock[\s-]*file[\s-]*maintenance/i.test(pr.title ?? '') || pr.headRef === LOCKFILE_BRANCH

/**
 * Why a lock file maintenance PR's checks hold it, or []: the `sites` ruleset's checks (ci / ci-site, axe / axe) must
 * each have run on its last commit as GitHub Actions jobs and every run of them succeeded (skipped or neutral is not
 * enough), as merge-renovate requires before it merges one. Any other check run, such as the skipped wrapper jobs ci
 * and axe, is judged by the general rule in decideDependencyRun.
 * @param {Pick<Pr, 'checks' | 'statuses'>} pr
 * @returns {string[]}
 */
export function maintenanceCheckProblems(pr) {
  const problems = []
  for (const name of SITE_REQUIRED) {
    if ((pr.statuses ?? []).some((s) => s.context === name)) problems.push(`required check ${name} is also a commit status, not only a GitHub Actions run`)
    const runs = pr.checks.filter((c) => c.name === name)
    if (runs.length === 0) problems.push(`required check ${name} has not run`)
    for (const r of runs) {
      if (r.app !== ACTIONS_APP) problems.push(`required check ${name} comes from ${r.app ?? 'no App'}, not GitHub Actions`)
      else if (r.status !== 'completed') problems.push(`required check ${name} is ${r.status}`)
      else if (r.conclusion !== 'success') problems.push(`required check ${name} is ${r.conclusion}`)
    }
  }
  return problems
}

/**
 * Why a lock file maintenance PR's commit statuses hold it, or []: every status on its last commit but Renovate's
 * stability status, which Renovate never clears there, must be a success, and every one must have been read.
 * @param {Pick<Pr, 'statuses' | 'statusCount'>} pr
 * @returns {string[]}
 */
export function maintenanceStatusProblems(pr) {
  if (!Array.isArray(pr.statuses) || pr.statuses.length !== pr.statusCount) return ['its commit statuses could not all be read']
  return pr.statuses.filter((s) => s.context !== STABILITY && s.state !== 'success').map((s) => `commit status ${s.context} is ${s.state}`)
}

/**
 * @typedef {{ number: number, merged: boolean, mergeSha: string, baseRef: string, authorId: number, headRef: string,
 *   files: { name: string, status: string, patch?: string, previous?: string | null }[], commits: { authorId: number | null, verified: boolean }[],
 *   checks: { name: string, status: string, conclusion: string | null, app?: string | null }[], statusState: string, statusCount: number,
 *   statuses?: { context: string, state: string }[] | null, title?: string, body?: string | null,
 *   packageJson?: { before: string | null, after: string | null }, direct?: Set<string> | null }} Pr
 * @param {{ base: { sha: string, tag: string } | null, head: string, compareStatus: string | null,
 *   commits: { sha: string, pr: Pr | null, commit?: Parameters<typeof platformSyncProblems>[0] }[] }} facts
 * @returns {{ ok: boolean, nothing: boolean, reasons: string[], prs: number[] }}
 */
export function decideDependencyRun(facts) {
  const reasons = []
  if (!facts.base) {
    return { ok: false, nothing: false, reasons: ['no earlier release by the release App: the first release must be a version tag'], prs: [] }
  }
  if (facts.compareStatus === 'identical') return { ok: true, nothing: true, reasons: [], prs: [] }
  if (facts.compareStatus !== 'ahead') {
    return { ok: false, nothing: false, reasons: [`main is not ahead of ${facts.base.tag} (GitHub says ${facts.compareStatus})`], prs: [] }
  }

  for (const { sha, pr, commit } of facts.commits) {
    const short = sha.slice(0, 7)
    if (!pr || !pr.merged || pr.mergeSha !== sha) {
      const sync = platformSyncProblems(commit)
      if (sync.length > 0) reasons.push(`${short} is not the merge of a pull request, nor platform's file sync: ${sync.join('; ')}`)
      continue
    }
    const n = `#${pr.number}`
    // Renovate's lock file maintenance, released by merge-renovate's lock-file rule (W-4587).
    const notMaintenance = pr.authorId === RENOVATE_ID ? maintenanceProblems(pr) : null
    const maintenance = notMaintenance?.length === 0
    if (pr.baseRef !== 'main') reasons.push(`${n} was not merged into main`)
    if (pr.authorId === RENOVATE_ID) {
      // Renovate's PRs are judged only as Renovate's: none falls through to the build-inert rules below.
      if (!pr.headRef.startsWith('renovate/')) reasons.push(`${n} is not from a renovate/ branch`)
      if (pr.commits.length === 0 || !pr.commits.every((c) => c.authorId === RENOVATE_ID && c.verified)) {
        reasons.push(`${n} has commits that are not Renovate's verified commits`)
      }
      // pnpm-lock.yaml, plus package.json only for a pnpm update's `packageManager` line.
      const lock = pr.files.find((f) => f.name === 'pnpm-lock.yaml' && f.status === 'modified')
      const pkg = pr.files.find((f) => f.name === 'package.json' && f.status === 'modified')
      const others = pr.files.filter((f) => f !== lock && f !== pkg)
      if (!lock || others.length > 0) reasons.push(`${n} changed more than pnpm-lock.yaml`)
      else {
        for (const p of lockfileChanges(lock.patch, pr.direct ?? null, { versions: !maintenance }).problems) reasons.push(`${n}: ${p}`)
        if (pkg) for (const p of packageManagerProblems(pr.packageJson?.before, pr.packageJson?.after)) reasons.push(`${n}: ${p}`)
      }
    } else {
      // Anyone else's PR only when it cannot change the built site.
      for (const p of inertPrProblems(pr)) reasons.push(`${n} is not Renovate's and ${p}`)
    }
    const failing = pr.checks.filter((c) => c.status !== 'completed' || !OK_CONCLUSIONS.has(c.conclusion))
    if (pr.checks.length === 0) reasons.push(`${n} has no checks`)
    for (const c of failing) reasons.push(`${n}: check ${c.name} is ${c.conclusion ?? c.status}`)
    if (maintenance) {
      for (const p of maintenanceCheckProblems(pr)) reasons.push(`${n}: ${p}`)
      for (const p of maintenanceStatusProblems(pr)) reasons.push(`${n}: ${p}`)
    } else if (pr.statuses === null) reasons.push(`${n}: its commit status could not be read`)
    else if (pr.statusCount > 0 && pr.statusState !== 'success') reasons.push(`${n}: commit status is ${pr.statusState}`)
    // A PR that calls itself lock file maintenance but isn't exactly Renovate's is never judged as an ordinary update.
    if (notMaintenance?.length > 0 && claimsMaintenance(pr)) {
      reasons.push(`${n} is not Renovate's lock file maintenance as merge-renovate reads it: ${notMaintenance.join('; ')}`)
    }
  }
  if (facts.commits.length === 0) reasons.push('main is ahead of the last release but no commits were listed')
  const prs = facts.commits.map((c) => c.pr?.number).filter(Boolean)
  // A gap of platform syncs and build-inert PRs alone changes nothing that is built, so there is nothing to publish.
  const updates = facts.commits.filter(({ sha, pr }) => pr?.merged && pr.mergeSha === sha && pr.authorId === RENOVATE_ID).length
  if (reasons.length === 0 && updates === 0) return { ok: true, nothing: true, reasons, prs }
  return { ok: reasons.length === 0, nothing: false, reasons, prs }
}

/**
 * Reads the facts from GitHub's API and decides.
 * @param {string} token @param {string} repo `owner/name` @param {string} head the fixed commit
 */
export async function checkDependencyRun(token, repo, head) {
  const latest = await gh(token, `/repos/${repo}/releases/latest`)
  let base = null
  if (latest && latest.author?.id === RELEASE_BOT_ID) {
    const commit = await gh(token, `/repos/${repo}/commits/${encodeURIComponent(latest.tag_name)}`)
    if (commit) base = { sha: commit.sha, tag: latest.tag_name }
  }
  const facts = { base, head, compareStatus: null, commits: [] }
  if (base) {
    const cmp = await gh(token, `/repos/${repo}/compare/${base.sha}...${head}?per_page=1`)
    facts.compareStatus = cmp?.status ?? 'missing'
    if (facts.compareStatus === 'ahead') {
      const commits = await ghAll(token, `/repos/${repo}/compare/${base.sha}...${head}`, (p) => p?.commits ?? [])
      for (const c of commits) {
        const pr = await readPr(token, repo, c.sha)
        facts.commits.push({ sha: c.sha, pr, commit: pr ? undefined : await readCommit(token, repo, c.sha) })
      }
    }
  }
  return { ...decideDependencyRun(facts), base }
}

/** A commit's author, committer, signature, parents and files, for platformSyncProblems. */
async function readCommit(token, repo, sha) {
  // Every page of the commit's files, not just the first: a page can stop short of the whole list. The first page also
  // carries the commit's details.
  let c = null
  const files = await ghAll(token, `/repos/${repo}/commits/${sha}`, (page) => {
    c ??= page
    return page?.files ?? []
  })
  if (!c) return null
  // Who pushed it to main: GitHub's record of the branch update, which, unlike the author, no commit can set. Only
  // the platform App's own pushes are looked at; none found means no exemption.
  const pusherId = await ghFind(
    token,
    `/repos/${repo}/activity?ref=refs/heads/main&activity_type=push&actor=${encodeURIComponent('coderizehq-platform[bot]')}&per_page=100`,
    (a) => (a.after === sha ? (a.actor?.id ?? null) : undefined),
  )
  return {
    pusherId: pusherId ?? null,
    authorId: c.author?.id ?? null,
    committerId: c.committer?.id ?? null,
    verified: Boolean(c.commit?.verification?.verified),
    parents: c.parents?.length ?? 0,
    files: files.map((f) => ({ name: f.filename, status: f.status, previous: f.previous_filename ?? null })),
    // ghAll reads until a short page, and throws past 5000 files, so the list is whole when it returns.
    filesComplete: true,
  }
}

/** A file's text at a commit, or null. */
async function readText(token, repo, path, ref) {
  const f = await gh(token, `/repos/${repo}/contents/${path}?ref=${ref}`)
  return typeof f?.content === 'string' ? Buffer.from(f.content, 'base64').toString('utf8') : null
}

/** A merged PR's facts for decideDependencyRun, or null when `sha` is no PR's merge. */
export async function readPr(token, repo, sha) {
  const pulls = (await gh(token, `/repos/${repo}/commits/${sha}/pulls`)) ?? []
  const p = pulls.find((x) => x.merge_commit_sha === sha)
  if (!p) return null
  const [files, commits, checks, status] = await Promise.all([
    ghAll(token, `/repos/${repo}/pulls/${p.number}/files`),
    ghAll(token, `/repos/${repo}/pulls/${p.number}/commits`),
    ghAll(token, `/repos/${repo}/commits/${p.head.sha}/check-runs`, (page) => page?.check_runs ?? []),
    gh(token, `/repos/${repo}/commits/${p.head.sha}/status?per_page=100`),
  ])
  // package.json before and after the merge itself: the squash commit's parent and the squash commit. A PR's base.sha
  // can move after it merges, so it is not the state the merge changed.
  let packageJson
  if (files.some((f) => f.filename === 'package.json')) {
    const merge = await gh(token, `/repos/${repo}/commits/${sha}`)
    const parent = merge?.parents?.length === 1 ? merge.parents[0].sha : null
    packageJson = {
      before: parent ? await readText(token, repo, 'package.json', parent) : null,
      after: await readText(token, repo, 'package.json', sha),
    }
  }
  // The direct dependencies from the lockfile at the merge, not the diff, which shows only the lines that moved. One
  // that can't be read (an error, or over the contents API's 1 MB, where it comes back empty) leaves every package
  // direct.
  let direct = null
  if (files.some((f) => f.filename === 'pnpm-lock.yaml')) {
    direct = directDependencies(await readText(token, repo, 'pnpm-lock.yaml', sha).catch(() => null))
  }
  return {
    number: p.number,
    title: p.title ?? '',
    body: p.body ?? null,
    merged: Boolean(p.merged_at),
    packageJson,
    direct,
    mergeSha: p.merge_commit_sha,
    baseRef: p.base.ref,
    authorId: p.user?.id,
    headRef: p.head.ref,
    files: files.map((f) => ({ name: f.filename, status: f.status, patch: f.patch, previous: f.previous_filename ?? null })),
    commits: commits.map((c) => ({ authorId: c.author?.id ?? null, verified: Boolean(c.commit?.verification?.verified) })),
    checks: checks.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, app: c.app?.slug ?? null })),
    statusState: status?.state ?? 'pending',
    statusCount: status?.total_count ?? 0,
    // The latest status of each context on the PR's last commit, as the combined status lists them: lock file
    // maintenance passes with every one but renovate/stability-days a success (maintenanceStatusProblems).
    // null when GitHub couldn't show them (gh's null on a 404), which holds the PR rather than reading as no statuses.
    statuses: status ? (status.statuses ?? []).map((s) => ({ context: s.context, state: s.state })) : null,
  }
}
