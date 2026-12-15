// The dependency audit ci-site and ci-node run (plan, Phase 3 "Shared workflows"): `pnpm audit` (pnpm 11+ asks the
// npm registry's bulk advisory endpoint), failing on any advisory at moderate or above that isn't ignored.
//
// Ignores live in the repo's audit-ignore.json, and each one needs a reason and an expiry date:
//   [{ "id": "GHSA-xxxx-xxxx-xxxx", "reason": "only reachable from the build, never shipped", "expires": "2026-12-31" }]
// An expired ignore fails the check, so an exception can't quietly become permanent. pnpm's own auditConfig
// (package.json or pnpm-workspace.yaml) is refused, since it takes neither a reason nor a date.
//
// Fleet-wide ignores live in this repo's audit-ignore-global.json, for an advisory many repos meet the same way (css-what
// under svgo under astro, December 2026). Each also names `via`, a package every path to the advisory must run through:
//   [{ "id": "GHSA-…", "via": "svgo", "reason": "…", "expires": "2027-03-12" }]
// A repo where any path to that package avoids `via` still fails, so a global ignore never covers a use nobody judged.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { runIfMain, summary } from './lib/report.mjs'

export const IGNORE_FILE = 'audit-ignore.json'
export const GLOBAL_IGNORE_FILE = 'audit-ignore-global.json'
const PACKAGE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
export const FAILING = new Set(['moderate', 'high', 'critical'])
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/

/**
 * Checks the ignore file's entries.
 * @param {unknown} list the parsed audit-ignore.json (or, with `global`, audit-ignore-global.json)
 * @param {string} today YYYY-MM-DD (UTC)
 * @param {{ global?: boolean }} [options] global: the fleet-wide file, whose entries also need `via`
 * @returns {{ ids: Set<string>, via: Map<string, string>, problems: string[] }}
 */
export function readIgnores(list, today, { global = false } = {}) {
  const name = global ? GLOBAL_IGNORE_FILE : IGNORE_FILE
  const problems = []
  const ids = new Set()
  const via = new Map()
  const shape = global ? '{ id, via, reason, expires }' : '{ id, reason, expires }'
  if (!Array.isArray(list)) return { ids, via, problems: [`${name} must be a JSON array of ${shape}`] }
  for (const [i, entry] of list.entries()) {
    const where = `${name}[${i}]`
    const { id, reason, expires } = entry ?? {}
    if (typeof id !== 'string' || !GHSA.test(id)) {
      problems.push(`${where}: id must be a GitHub advisory id (GHSA-xxxx-xxxx-xxxx), not ${JSON.stringify(id)}`)
      continue
    }
    if (ids.has(id)) problems.push(`${where}: ${id} is listed twice`)
    if (typeof reason !== 'string' || reason.trim().length < 10) problems.push(`${where}: ${id} needs a reason (why it's safe to ship, in a sentence)`)
    if (typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(`${expires}T00:00:00Z`))) {
      problems.push(`${where}: ${id} needs an expiry date (expires: YYYY-MM-DD)`)
    } else if (expires < today) {
      problems.push(`${where}: the ignore for ${id} expired on ${expires}; fix the dependency or renew the ignore with a new reason`)
    }
    if (global) {
      if (typeof entry.via !== 'string' || !PACKAGE.test(entry.via)) {
        problems.push(`${where}: ${id} needs via, the package every path to the advisory must run through (e.g. svgo)`)
      } else via.set(id, entry.via)
    }
    ids.add(id)
  }
  return { ids, via, problems }
}

/**
 * True when every path of every finding runs through `via` (a whole segment of pnpm's "a>b>c" path).
 * @param {any} advisory one advisory of `pnpm audit --json`
 * @param {string} via
 */
export function onlyVia(advisory, via) {
  const paths = (advisory.findings ?? []).flatMap((f) => f.paths ?? [])
  return paths.length > 0 && paths.every((p) => p.split('>').slice(0, -1).includes(via))
}

/** Refuses pnpm's own audit ignores, which skip both the reason and the date. */
export function auditConfigProblems(pkg, workspaceYaml) {
  const problems = []
  if (pkg?.pnpm?.auditConfig) problems.push(`package.json sets pnpm.auditConfig; list ignores in ${IGNORE_FILE} instead, each with a reason and an expiry`)
  if (/^auditConfig\s*:/m.test(workspaceYaml ?? '')) problems.push(`pnpm-workspace.yaml sets auditConfig; list ignores in ${IGNORE_FILE} instead, each with a reason and an expiry`)
  return problems
}

/**
 * Judges `pnpm audit --json` output against the ignores.
 * @param {{ advisories?: Record<string, any> }} report
 * @param {Set<string>} ignored the repo's own ignores
 * @param {Map<string, string>} [globalVia] fleet-wide ignores: advisory id → the package every path must run through
 */
export function judgeAudit(report, ignored, globalVia = new Map()) {
  const failing = []
  const skipped = []
  const used = new Set()
  for (const a of Object.values(report.advisories ?? {})) {
    if (!FAILING.has(a.severity)) continue
    const id = a.github_advisory_id
    const line = `${a.module_name} ${a.findings?.map((f) => f.version).join(', ') ?? ''}: ${id} [${a.severity}] ${a.title} (fixed in ${a.patched_versions})`
    if (ignored.has(id)) {
      used.add(id)
      skipped.push(line)
    } else if (globalVia.has(id) && onlyVia(a, globalVia.get(id))) {
      skipped.push(`${line} [fleet-wide, via ${globalVia.get(id)}]`)
    } else if (globalVia.has(id)) {
      failing.push(`${line}; ${GLOBAL_IGNORE_FILE} covers it only via ${globalVia.get(id)}, and a path here avoids it`)
    } else failing.push(line)
  }
  const unused = [...ignored].filter((id) => !used.has(id))
  return { failing: failing.sort(), skipped: skipped.sort(), unused }
}

/** Runs `pnpm audit --json` in `dir`; it exits non-zero when it finds anything, so the output decides. */
export async function runAudit(dir) {
  const { stdout } = await promisify(execFile)('pnpm', ['audit', '--json'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 }).catch((err) => err)
  try {
    const report = JSON.parse(stdout)
    if (report.error) throw new Error(report.error.message ?? JSON.stringify(report.error))
    return report
  } catch (err) {
    throw new Error(`pnpm audit gave no report: ${err.message}\n${String(stdout).slice(0, 2000)}`)
  }
}

async function main() {
  const dir = path.resolve(process.env.REPO_DIR ?? '.')
  const today = new Date().toISOString().slice(0, 10)
  const readText = (f) => readFile(path.join(dir, f), 'utf8').catch(() => null)

  const problems = []
  let ignores = { ids: new Set(), problems: [] }
  const ignoreText = await readText(IGNORE_FILE)
  if (ignoreText !== null) {
    try {
      ignores = readIgnores(JSON.parse(ignoreText), today)
    } catch (err) {
      ignores.problems.push(`${IGNORE_FILE} is not valid JSON: ${err.message}`)
    }
  }
  problems.push(...ignores.problems)
  // The fleet-wide list ships with these scripts, from the same commit of this repo.
  const globalPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', GLOBAL_IGNORE_FILE)
  let globals = { ids: new Set(), via: new Map(), problems: [] }
  const globalText = await readFile(globalPath, 'utf8').catch(() => null)
  if (globalText !== null) {
    try {
      globals = readIgnores(JSON.parse(globalText), today, { global: true })
    } catch (err) {
      globals.problems.push(`${GLOBAL_IGNORE_FILE} is not valid JSON: ${err.message}`)
    }
  }
  problems.push(...globals.problems)
  problems.push(...auditConfigProblems(JSON.parse((await readText('package.json')) ?? '{}'), await readText('pnpm-workspace.yaml')))

  const { failing, skipped, unused } = judgeAudit(await runAudit(dir), ignores.ids, globals.via)
  for (const line of skipped) console.log(`::notice::ignored: ${line}`)
  for (const id of unused) console.log(`::notice::${IGNORE_FILE} ignores ${id}, which no longer applies; remove it`)
  problems.push(...failing)

  if (problems.length) {
    for (const p of problems) console.log(`::error::${p}`)
    summary(`### Dependency audit\n\n${problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  console.log(`No advisories at moderate or above${skipped.length ? ` apart from ${skipped.length} ignored` : ''}.`)
}

runIfMain(import.meta.url, main)
