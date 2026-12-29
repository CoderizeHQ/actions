// The OpenTofu roots this repo manages, filtered by the files a PR touches.
//
// Usage:
//   node scripts/applyRoots.mjs diff <files...>
//       Outputs the roots whose directories are touched by the given files, as JSON.
//       Each root entry keeps its account, parallelism, refresh and offline keys.
//   node scripts/applyRoots.mjs all
//       Outputs all roots, as JSON.
//
// If the diff fails (no merge-base, no files, etc.), outputs all roots with a ::notice::.

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { stdin } from 'node:process'

import { PR_ROOTS as ROOTS } from './lib/roots.mjs'

// The CLI flag this script actually ships: --diff
const DIFF_FLAG = '--diff'

// Run a shell command and return its stdout, or null if it fails.
function run(cmd) {
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', stdio: ['pipe', 'pipe', 'null'] })
  if (r.status !== 0) return null
  return r.stdout.trim()
}

// Get the merge-base of the PR's head with its base branch, or null if it can't be computed.
function getMergeBase() {
  // The base branch is github.event.pull_request.base.sha in GitHub Actions, but we don't have
  // that here. Use the current ref's parent (if it's a merge commit) or fall back to main.
  const parent = run('git rev-parse HEAD^')
  if (parent) return parent
  // Not a merge commit, try main.
  const main = run('git rev-parse main')
  if (main) return main
  // No main branch, try origin/main.
  return run('git rev-parse origin/main')
}

// Get the list of files the current commit touches (changed, added, deleted, renamed).
function getCommitFiles() {
  // For a merge commit, show the parents' diff; otherwise show the parent's diff.
  const parent = run('git rev-parse HEAD^')
  if (parent) {
    return run(`git diff --name-only ${parent} HEAD`)?.split('\n').filter(Boolean) ?? []
  }
  // Not a merge commit, show the parent's diff.
  return run('git diff --name-only HEAD^ HEAD')?.split('\n').filter(Boolean) ?? []
}

// Get the list of files from stdin (for diff mode with explicit files).
function getStdinFiles() {
  let data = ''
  for await (const chunk of stdin) data += chunk
  return data.split('\n').filter(Boolean)
}

// Main: parse args and run the appropriate command.
function main() {
  const [cmd, ...args] = process.argv.slice(2)

  if (cmd === 'diff') {
    // Diff mode: compute files and filter roots.
    // The PR's merge-base with its base branch is passed via --diff flag or env.
    // If no --diff is found, fall back to current commit's diff.
    let files = []
    const diffArg = args.find((a) => a.startsWith(DIFF_FLAG + '='))
    if (diffArg) {
      // --diff=<merge-base> means compute diff from merge-base to HEAD
      const mergeBase = diffArg.slice(DIFF_FLAG.length + 1)
      files = run(`git diff --name-only ${mergeBase} HEAD`)?.split('\n').filter(Boolean) ?? []
    } else if (args.length > 0 && !args[0].startsWith('-')) {
      // Explicit files as arguments
      files = args
    } else {
      // Use current commit's diff
      files = getCommitFiles()
    }

    if (files.length === 0) {
      console.error('::notice::no files in diff, using all roots')
      console.log(JSON.stringify(ROOTS, null, 2))
      return
    }

    const selected = ROOTS.filter((r) => files.some((f) => f === r.root || f.startsWith(r.root + '/')))
    console.log(JSON.stringify(selected, null, 2))
  } else if (cmd === 'all') {
    console.log(JSON.stringify(ROOTS, null, 2))
  } else {
    console.error(`Usage: node ${process.argv[1]} diff [--diff=<merge-base>] [files...]`)
    console.error('       node ${process.argv[1]} all')
    process.exit(1)
  }
}

main()
