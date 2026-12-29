// The select job of ci-tofu.yml runs this script to determine which OpenTofu roots are affected by a PR. It runs in
// diff mode against the PR's merge-base with its base branch, or falls back to the default roots if the script is
// absent or diff fails.
//
// Usage:
//   node scripts/applyRoots.mjs --diff <merge-base> <head>
//   node scripts/applyRoots.mjs --diff <merge-base>        # head defaults to HEAD
//   node scripts/applyRoots.mjs --diff                     # merge-base defaults to merge-base with base, head to HEAD
//   node scripts/applyRoots.mjs --default                  # output the default roots unchanged

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultRoots, selectRoots } from './lib/roots.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * The git command, run with the given arguments.
 * @param {string[]} args
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
const git = (args) => spawnSync('git', args, { encoding: 'utf8', cwd: join(__dirname, '..') })

/**
 * The merge-base of the current branch with its base branch.
 * @param {string} [base='origin/base'] the base branch to merge with
 * @returns {string} the merge-base commit SHA
 */
const mergeBaseWith = (base = 'origin/base') => {
  // Try to get the base branch's SHA from GitHub context first (PR events have base.sha)
  const baseSha = process.env.GITHUB_EVENT_BASE_SHA
  if (baseSha) return baseSha

  // Fallback to git merge-base with origin/base
  const res = git(['merge-base', 'HEAD', base])
  if (res.status !== 0) throw new Error(`git merge-base failed: ${res.stderr}`)
  return res.stdout.trim()
}

/**
 * The list of changed file paths (added, deleted, renamed) between the merge-base and the head.
 * @param {string} mergeBase the merge-base commit SHA
 * @returns {string[]} the changed file paths relative to the repository root
 */
const changedFiles = (mergeBase) => {
  // Get the files changed between merge-base and HEAD
  // Use --name-status to get status and path
  const res = git(['diff', '--name-status', `${mergeBase}..HEAD`])
  if (res.status !== 0) throw new Error(`git diff failed: ${res.stderr}`)

  // Parse the output: status<TAB>path for each changed file
  const files = []
  for (const line of res.stdout.trim().split('\n').filter(Boolean)) {
    const [status, path] = line.split('\t')
    if (status && path) files.push(path)
  }
  return files
}

/**
 * The affected roots for a set of changed file paths.
 * @param {string[]} paths
 * @returns {string[]} the affected root names
 */
const affectedRoots = (paths) => {
  return selectRoots(paths)
}

// Parse command line arguments
const args = process.argv.slice(2)
const mode = args[0]

if (mode === '--default') {
  // Output the default roots unchanged
  console.log(defaultRoots())
  process.exit(0)
}

if (mode === '--diff') {
  // Diff mode: compute affected roots between merge-base and head
  try {
    const mergeBase = args[1] ?? mergeBaseWith()
    const files = changedFiles(mergeBase)
    const roots = affectedRoots(files)

    // Output as JSON array for GitHub Actions matrix
    console.log(JSON.stringify(roots.length > 0 ? roots : []))
    process.exit(0)
  } catch (err) {
    // If diff fails (e.g., missing merge-base), fall back to default roots
    console.warn(`Diff mode failed (${err.message}), falling back to default roots`)
    console.log(defaultRoots())
    process.exit(0)
  }
}

// Unknown mode or no mode: show help
console.error(`Usage:
  node scripts/applyRoots.mjs --diff <merge-base> <head>
  node scripts/applyRoots.mjs --diff <merge-base>
  node scripts/applyRoots.mjs --diff
  node scripts/applyRoots.mjs --default

Diff mode (default when no mode specified):
  Computes the merge-base of HEAD with its base branch and outputs the roots
  affected by the changes between merge-base and HEAD.

  If <merge-base> is provided, use it instead of computing merge-base.
  If <head> is provided, use it instead of HEAD.

Default mode (--default):
  Outputs the default roots unchanged.
`)
process.exit(1)
