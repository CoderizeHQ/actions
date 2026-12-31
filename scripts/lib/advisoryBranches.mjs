// Branch identification and PR selection utilities for advisory sweep update-branches feature (W-4785).

import { gh, ghAll } from './github.mjs'

/** Pattern for advisory fix branches created by this script. */
export const ADVISORY_BRANCH_PREFIX = 'fix/advisories-'

/** Pattern for Renovate branches that should be skipped. */
export const RENOVATE_BRANCH_PREFIX = 'renovate/'

/**
 * True when the branch name looks like an advisory fix branch from this script.
 * @param {string} branch
 */
export function isAdvisoryBranch(branch) {
  return branch.startsWith(ADVISORY_BRANCH_PREFIX)
}

/**
 * True when the branch name looks like a Renovate branch.
 * @param {string} branch
 */
export function isRenovateBranch(branch) {
  return branch.startsWith(RENOVATE_BRANCH_PREFIX)
}

/**
 * Extract GHSA IDs from a PR body or commit message.
 * @param {string | null | undefined} text
 * @returns {string[]} unique GHSA IDs in the order first seen
 */
export function extractGhsaIds(text) {
  if (!text) return []
  const ids = []
  const seen = new Set()
  for (const match of text.matchAll(/GHSA(-[23456789cfghjmpqrvwx]{4}){3}/g)) {
    const id = match[0]
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

/**
 * True when the PR is a draft.
 * @param {{ draft: boolean }} pr
 */
export function isDraft(pr) {
  return !!pr.draft
}

/**
 * True when the PR head ref is at the base branch (already merged or same as base).
 * @param {{ head: { ref: string }, base: { ref: string } }} pr
 */
export function isAtBaseBranch(pr) {
  return pr.head.ref === pr.base.ref
}

/**
 * Get GHSA IDs fixed by a merged PR. Looks in:
 * - PR body
 * - Commit messages in the merge
 * @param {string} token GitHub token
 * @param {{ number: number, body?: string, head: { ref: string } }} pr
 * @param {string} repo owner/repo
 * @returns {Promise<string[]>} unique GHSA IDs
 */
export async function getGhsaIdsFixedByPr(token, pr, repo) {
  const ids = new Set()
  
  // First extract from PR body
  for (const id of extractGhsaIds(pr.body ?? '')) {
    ids.add(id)
  }
  
  // Then check commits for more GHSA IDs
  try {
    const commits = await ghAll(token, `/repos/${repo}/pulls/${pr.number}/commits`, (c) => c ?? [])
    for (const commit of commits) {
      const message = commit.commit?.message ?? ''
      for (const id of extractGhsaIds(message)) {
        ids.add(id)
      }
    }
  } catch {
    // If we can't fetch commits, just use PR body IDs
  }
  
  return [...ids]
}

/**
 * Get the latest CI run for a PR and check its audit step.
 * @param {string} token GitHub token
 * @param {string} repo owner/repo
 * @param {number} prNumber PR number
 * @param {string[]} targetGhsaIds GHSA IDs we're looking for in the audit log
 * @returns {Promise<{ willUpdate: boolean, reason?: string }>} if PR should be updated
 */
export async function checkAuditStep(token, repo, prNumber, targetGhsaIds) {
  // Get the latest CI run for this PR
  const runs = await ghAll(token, `/repos/${repo}/actions/runs?head_sha=${prNumber}`, (r) => r.workflow_runs ?? [])
  if (!runs.length) {
    return { willUpdate: false, reason: 'no CI runs found' }
  }
  
  // Get the latest run
  const latestRun = runs[0]
  if (latestRun.status !== 'completed') {
    return { willUpdate: false, reason: 'latest CI run not completed' }
  }
  if (latestRun.conclusion !== 'failure') {
    return { willUpdate: false, reason: 'latest CI run not failed' }
  }
  
  // Get jobs for this run
  const jobs = await ghAll(token, `/repos/${repo}/actions/runs/${latestRun.id}/jobs`, (j) => j.jobs ?? [])
  
  // Find the "Dependency audit" step in each job
  for (const job of jobs) {
    const steps = await ghAll(token, `/repos/${repo}/actions/jobs/${job.id}/logs`, (l) => {
      // The logs endpoint returns a redirect to the actual log
      return l instanceof Blob ? [] : []
    })
    
    // Try to get the audit step log
    // We need to find which step is the dependency audit
    const stepDetails = await ghAll(token, `/repos/${repo}/actions/jobs/${job.id}/steps`, (s) => s.steps ?? [])
    
    for (const step of stepDetails) {
      if (step.name.toLowerCase().includes('audit') || step.name.toLowerCase().includes('dependency')) {
        // Get the log for this step
        try {
          const logRes = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, {
            headers: { authorization: `Bearer ${token}` }
          })
          if (logRes.ok) {
            const log = await logRes.text()
            // Check if the log contains any of our target GHSA IDs
            for (const ghsaId of targetGhsaIds) {
              if (log.includes(ghsaId)) {
                return { willUpdate: true }
              }
            }
          }
        } catch {
          // If we can't get the log, skip this step
        }
      }
    }
  }
  
  return { willUpdate: false, reason: 'no audit failure found for target GHSA IDs' }
}

/**
 * Get open PRs that should be considered for branch update.
 * Filters out drafts, fork PRs, renovate branches, and PRs already at main.
 * @param {string} token GitHub token
 * @param {string} repo owner/repo
 * @returns {Promise<Array<{ number: number, title: string, head: { ref: string }, base: { ref: string }, draft: boolean, head_repo?: { fork: boolean } }>>} PRs to check
 */
export async function getOpenPrsForUpdate(token, repo) {
  const prs = await ghAll(token, `/repos/${repo}/pulls?state=open&sort=created&direction=desc`, (p) => p ?? [])
  
  return prs.filter(pr => {
    // Skip drafts
    if (isDraft(pr)) return false
    
    // Skip fork PRs
    if (pr.head_repo?.fork) return false
    
    // Skip renovate branches
    if (isRenovateBranch(pr.head.ref)) return false
    
    // Skip if already at base branch
    if (isAtBaseBranch(pr)) return false
    
    return true
  })
}

/**
 * Get merged PRs from fix/advisories- branches in the last N days.
 * @param {string} token GitHub token
 * @param {string} repo owner/repo
 * @param {number} [days=7] Number of days to look back
 * @returns {Promise<Array<{ number: number, title: string, body?: string, head: { ref: string }, merged_at?: string }>>}
 */
export async function getMergedAdvisoryPrs(token, repo, days = 7) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

  // Get merged PRs with fix/advisories- branches
  const prs = await ghAll(token, `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&base=main&since=${since}`, (p) => p ?? [])

  return prs.filter(pr => pr.merged_at && isAdvisoryBranch(pr.head.ref))
}

/**
 * Update PR branches that have failed CI on advisory fixes.
 * @param {string} token GitHub token
 * @param {string} repo owner/repo (without prefix)
 * @param {string} baseBranch The base branch name (e.g., 'main')
 * @param {string[]} fixedGhsaIds GHSA IDs that were fixed in merged PRs
 * @returns {Promise<{ shouldUpdate: boolean, reason?: string }[]>} List of PRs to update with reasons
 */
export async function getPrsToUpdate(token, repo, baseBranch, fixedGhsaIds) {
  const results = []

  // Get open PRs
  const openPrs = await getOpenPrsForUpdate(token, repo)

  for (const pr of openPrs) {
    // Check if the latest CI run's audit step failed on any of our fixed GHSA IDs
    const runs = await ghAll(token, `/repos/${repo}/actions/runs?head_sha=${pr.head.sha}`, (r) => r.workflow_runs ?? [])
    if (!runs.length) continue

    const latestRun = runs[0]
    if (latestRun.status !== 'completed' || latestRun.conclusion !== 'failure') continue

    // Get jobs for this run
    const jobs = await ghAll(token, `/repos/${repo}/actions/runs/${latestRun.id}/jobs`, (j) => j.jobs ?? [])

    let shouldUpdate = false
    let reason = 'no audit failure found'
    for (const job of jobs) {
      // Get steps for this job
      const steps = await ghAll(token, `/repos/${repo}/actions/jobs/${job.id}/steps`, (s) => s.steps ?? [])

      for (const step of steps) {
        if (step.name.toLowerCase().includes('audit') || step.name.toLowerCase().includes('dependency')) {
          // Get the log for this step
          try {
            const logRes = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, {
              headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
            })
            if (logRes.ok) {
              const log = await logRes.text()
              // Check if the log contains any of our fixed GHSA IDs
              for (const ghsaId of fixedGhsaIds) {
                if (log.includes(ghsaId)) {
                  shouldUpdate = true
                  reason = `audit failed for ${ghsaId}`
                  break
                }
              }
            }
          } catch {
            // If we can't get the log, skip this step
          }
        }
      }

      if (shouldUpdate) break
    }

    if (shouldUpdate) {
      results.push({ prNumber: pr.number, reason })
    }
  }

  return results
}

/**
 * Update PR branches that have failed CI on advisory fixes.
 * @param {{ repo: string, status: string, advisories: Array }} result Result object to update
 * @param {string} token GitHub token
 * @param {string} repo owner/repo (without prefix)
 * @param {boolean} write Whether to actually perform writes
 */
export async function updateBranches(result, token, repo, write) {
  const githubRepo = 'CoderizeHQ/' + result.repo

  // Get merged advisory PRs from the last 7 days
  const mergedPrs = await ghAll(token, `/repos/${githubRepo}/pulls?state=closed&sort=updated&direction=desc&base=main&since=${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()}`, (p) => p ?? [])
  const advisoryPrs = mergedPrs.filter(pr => pr.merged_at && isAdvisoryBranch(pr.head.ref))

  // Collect all GHSA IDs fixed by merged advisory PRs
  const fixedGhsaIds = new Set()
  for (const pr of advisoryPrs) {
    // Extract from PR body
    const bodyIds = (pr.body ?? '').match(/GHSA(-[23456789cfghjmpqrvwx]{4}){3}/g) ?? []
    for (const id of bodyIds) fixedGhsaIds.add(id)

    // Extract from commits
    try {
      const commits = await ghAll(token, `/repos/${githubRepo}/pulls/${pr.number}/commits`, (c) => c ?? [])
      for (const commit of commits) {
        const message = commit.commit?.message ?? ''
        const commitIds = message.match(/GHSA(-[23456789cfghjmpqrvwx]{4}){3}/g) ?? []
        for (const id of commitIds) fixedGhsaIds.add(id)
      }
    } catch {
      // Skip if we can't fetch commits
    }
  }

  if (!fixedGhsaIds.size) {
    result.status = 'skipped-no-merged-advisories'
    return
  }

  // Get PRs that should be updated
  const prsToUpdate = await getPrsToUpdate(token, githubRepo, 'main', [...fixedGhsaIds])

  if (!prsToUpdate.length) {
    result.status = 'skipped-no-prs-to-update'
    return
  }

  // Update PR branches
  for (const { prNumber, reason } of prsToUpdate) {
    if (!write) {
      result.advisories.push({ ghsa: 'dry-run', package: 'pr-update', locked: [prNumber], decision: 'would-update', reason })
    } else {
      try {
        await gh('pr', 'update-branch', '--repo', githubRepo, '--pr', String(prNumber))
        result.advisories.push({ ghsa: 'updated', package: 'pr-update', locked: [prNumber], decision: 'updated' })
      } catch (err) {
        result.advisories.push({ ghsa: 'error', package: 'pr-update', locked: [prNumber], decision: 'failed', reason: err.message })
      }
    }
  }

  result.status = 'branches-updated'
}
