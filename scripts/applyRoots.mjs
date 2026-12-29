// platform's root selector for PRs: given a diff against a base ref, outputs the subset of PR_ROOTS whose root
// directory is touched. The diff includes changed, deleted, and both sides of renamed files.
//
// Usage:
//   node scripts/applyRoots.mjs --diff=<base-ref> [--roots=<json>]
// --diff=<base-ref>  The base ref to compare against (usually the merge-base of the PR head and base)
// --roots=<json>     JSON list of roots to filter (defaults to the default from ci-tofu.yml)
//
// Exit codes:
//   0  Success, output is a JSON list of selected roots
//   1  Error, output is the error message

import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { PR_ROOTS } from './lib/roots.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Parse command line arguments
function parseArgs(args) {
  const result = { diff: null, roots: null }
  for (const arg of args) {
    if (arg.startsWith('--diff=')) {
      result.diff = arg.substring(7)
    } else if (arg.startsWith('--roots=')) {
      result.roots = JSON.parse(arg.substring(8))
    }
  }
  return result
}

// Run a git command and return its output
function git(args, { cwd } = {}) {
  const { stdout, stderr, status } = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`)
  }
  return stdout.trim()
}

// Get the list of files changed between two refs
function diffFiles(baseRef, headRef = 'HEAD', { cwd } = {}) {
  // Use --name-status to get file status (A, M, D, R, etc.) and both sides of renames
  const output = git(['diff', '--name-status', '--full-index', `${baseRef}...${headRef}`], { cwd })
  const files = []
  for (const line of output.split('\n').filter(Boolean)) {
    const [status, file] = line.split('\t')
    if (status.startsWith('R')) {
      // Renamed file: both old and new names
      const [, oldName, newName] = line.split('\t')
      files.push(oldName, newName)
    } else {
      files.push(file)
    }
  }
  return files
}

// Check if a file is in a root directory
function fileInRoot(file, root) {
  // Handle both directory and file paths
  const prefix = `${root}/`
  return file === root || file.startsWith(prefix)
}

// Filter roots based on changed files
function selectRoots(files, roots) {
  const selected = []
  for (const rootConfig of roots) {
    const root = rootConfig.root
    // Check if any changed file is in this root
    if (files.some((file) => fileInRoot(file, root))) {
      selected.push(rootConfig)
    }
  }
  return selected
}

// Get the default roots from ci-tofu.yml
function getDefaultRoots() {
  const workflowPath = path.join(__dirname, '..', '..', '.github', 'workflows', 'ci-tofu.yml')
  if (!existsSync(workflowPath)) {
    return PR_ROOTS
  }
  const content = readFileSync(workflowPath, 'utf8')
  const match = content.match(/default: '\[(.+?)\]'/s)
  if (!match) {
    return PR_ROOTS
  }
  try {
    return JSON.parse(`[${match[1]}]`)
  } catch {
    return PR_ROOTS
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  if (!args.diff) {
    console.error('Error: --diff=<base-ref> is required')
    process.exit(1)
  }

  const cwd = process.cwd()
  const roots = args.roots ?? getDefaultRoots()

  try {
    const files = diffFiles(args.diff, 'HEAD', { cwd })
    const selected = selectRoots(files, roots)

    // Output as JSON
    console.log(JSON.stringify(selected, null, 2))
  } catch (error) {
    // If the diff can't be computed, output the roots unchanged with a notice
    console.error(`::notice::Failed to compute diff: ${error.message}`)
    console.log(JSON.stringify(roots, null, 2))
  }
}

// Export for testing
export { parseArgs, diffFiles, selectRoots, getDefaultRoots }

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}
