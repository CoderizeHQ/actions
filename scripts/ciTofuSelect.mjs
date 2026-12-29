import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { output, runIfMain, summary } from './lib/report.mjs'

export function selectRoots({ roots, files, rootsMap, selectFromPaths }) {
  if (!selectFromPaths) return roots
  const jobs = new Set(selectFromPaths(files).jobs)
  const directories = new Set(rootsMap.filter(({ job }) => jobs.has(job)).map(({ root }) => root))
  return roots.filter(({ root }) => directories.has(root))
}

async function main() {
  const { ROOTS, BASE, HEAD, EVENT, CALLER_DIR } = process.env
  const roots = JSON.parse(ROOTS)
  const selector = path.join(CALLER_DIR, 'scripts/applyRoots.mjs')
  let selected = roots
  if (EVENT === 'pull_request' && existsSync(selector)) {
    const diff = execFileSync('git', ['-C', CALLER_DIR, 'diff', '--name-status', `${BASE}...${HEAD}`, '--'], { encoding: 'utf8' })
    const { parseNameStatus, selectFromPaths } = await import(pathToFileURL(selector))
    const { roots: rootsMap } = await import(pathToFileURL(path.join(CALLER_DIR, 'scripts/lib/roots.mjs')))
    selected = selectRoots({ roots, files: parseNameStatus(diff), rootsMap, selectFromPaths })
  }
  const names = new Set(selected.map(({ root }) => root))
  const unaffected = roots.map(({ root }) => root).filter((root) => !names.has(root))
  output('roots', JSON.stringify(selected))
  output('count', selected.length)
  output('unaffected', JSON.stringify(unaffected))
  summary(`OpenTofu roots selected (${selected.length}): ${[...names].join(', ') || 'none'}`)
}

runIfMain(import.meta.url, main)
