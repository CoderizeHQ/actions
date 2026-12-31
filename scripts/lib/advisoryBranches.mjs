// Advisory branch update logic: find merged override PRs and update dependent PR branches
// Uses the gh CLI via command execution for branch updates
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const GHSA_PATTERN = /GHSA-[123456789abcdefghjkmnpqrstuvwxyz]{4}-[123456789abcdefghjkmnpqrstuvwxyz]{4}-[123456789abcdefghjkmnpqrstuvwxyz]{4}/gi
const exec = promisify(execFile)

/** Extract GHSA IDs from PR body text */
export function extractGHSAIds(text) {
  if (!text) return []
  const ids = new Set()
  let match
  while ((match = GHSA_PATTERN.exec(text)) !== null) {
    ids.add(match[0])
  }
  return [...ids]
}

/** Check if a branch name matches the fix/advisories pattern */
export function isAdvisoryBranch(branch) {
  return /^fix\/advisories-\d{8}-[a-f0-9]{8}$/.test(branch)
}

/** Parse GHSA ID from PR title (format: "fix(deps): ... for GHSA-xxxx-xxxx-xxxx") */
export function parseGHSAFromTitle(title) {
  if (!title) return null
  const match = title.match(GHSA_PATTERN)
  return match ? match[0] : null
}

/**
 * Find merged override PRs from fix/advisories- branches within a date range
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @param {string} since - ISO date string (e.g., "2026-12-01")
 * @returns {Promise<Array>} Array of PR objects with number, title, body, headRef, mergedAt
 */
export async function findMergedOverridePRs(token, repo, since) {
  const prs = []
  const path = `/repos/${repo}/pulls?state=merged&sort=merged&direction=desc&per_page=100`
  
  let url = `https://api.github.com${path}&merged_since=${since}T00:00:00Z`
  for (let page = 0; page < 50 && url; page++) {
    const res = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    })
    if (res.status === 404) return []
    if (!res.ok) throw new Error(`GET ${path.split('?')[0]}: ${res.status}`)
    
    const batch = await res.json()
    for (const pr of batch) {
      // Filter for fix/advisories- branches
      if (isAdvisoryBranch(pr.head.ref)) {
        prs.push({
          number: pr.number,
          title: pr.title,
          body: pr.body,
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          mergedAt: pr.merged_at,
          ghsaIds: extractGHSAIds(pr.body || pr.title || ''),
        })
      }
    }
    
    const link = res.headers.get('link') || ''
    url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1]
  }
  
  return prs
}

/**
 * List open PRs in a repository
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @returns {Promise<Array>} Array of open PR objects
 */
export async function listOpenPRs(token, repo) {
  const prs = []
  const path = `/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=100`
  
  let url = `https://api.github.com${path}`
  for (let page = 0; page < 50 && url; page++) {
    const res = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    })
    if (res.status === 404) return []
    if (!res.ok) throw new Error(`GET ${path.split('?')[0]}: ${res.status}`)
    
    const batch = await res.json()
    for (const pr of batch) {
      // Skip drafts, forks, and renovate branches
      if (pr.draft) continue
      if (pr.head.repo.full_name !== repo) continue
      if (pr.head.ref.startsWith('renovate/')) continue
      
      prs.push({
        number: pr.number,
        title: pr.title,
        body: pr.body,
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        baseRef: pr.base.ref,
        author: pr.user?.login,
      })
    }
    
    const link = res.headers.get('link') || ''
    url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1]
  }
  
  return prs
}

/**
 * Get the latest check runs for a commit
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @param {string} sha - Commit SHA
 * @returns {Promise<Array>} Array of check runs
 */
export async function getCommitCheckRuns(token, repo, sha) {
  try {
    const data = await gh(token, `/repos/${repo}/commits/${sha}/check-runs`)
    return data?.check_runs || []
  } catch (err) {
    if (err.message.includes('404')) return []
    throw err
  }
}

/**
 * Get workflow runs for a PR's head SHA
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @param {string} sha - Commit SHA
 * @returns {Promise<Array>} Array of workflow runs
 */
export async function getWorkflowRuns(token, repo, sha) {
  try {
    const data = await gh(token, `/repos/${repo}/commits/${sha}/check-runs?per_page=100`)
    return data?.check_runs || []
  } catch (err) {
    if (err.message.includes('404')) return []
    throw err
  }
}

/**
 * Get job logs for a check run to check if it failed with specific GHSA
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @param {number} jobId - Job ID
 * @returns {Promise<string>} Job log text
 */
export async function getJobLogs(token, repo, jobId) {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    })
    if (res.status === 404) return ''
    if (!res.ok) throw new Error(`GET jobs/${jobId}/logs: ${res.status}`)
    return await res.text()
  } catch (err) {
    if (err.message.includes('404')) return ''
    throw err
  }
}

/**
 * Check if the latest "Dependency audit" step failed for specific GHSA IDs
 * @param {string} token - GitHub PAT
 * @param {string} repo - Owner/repo
 * @param {object} pr - PR object with headSha
 * @param {Array<string>} ghsaIds - GHSA IDs to check for
 * @returns {Promise<boolean>} True if audit step failed with the GHSA
 */
export async function checkAuditStepFailed(token, repo, pr, ghsaIds) {
  if (!pr.headSha || !ghsaIds.length) return false
  
  // Get check runs for the commit
  const checkRuns = await getCommitCheckRuns(token, repo, pr.headSha)
  
  // Find the "Dependency audit" check run
  const auditRun = checkRuns.find(run => 
    run.name.toLowerCase().includes('dependency audit') || 
    run.name === 'ci' || 
    run.name === 'ci / ci-node'
  )
  
  if (!auditRun) {
    // No dependency audit found - check all check runs
    return false
  }
  
  // Check if the run failed
  if (auditRun.conclusion !== 'failure') return false
  
  // Get the job ID from the check run
  const jobId = auditRun?.details_url ? 
    /jobs\/(\d+)/.exec(auditRun.details_url)?.[1] : null
  
  if (!jobId) return false
  
  // Get job logs to verify the GHSA is mentioned
  const logs = await getJobLogs(token, repo, jobId)
  
  // Check if any of the GHSA IDs appear in the logs
  const logsLower = logs.toLowerCase()
  return ghsaIds.some(ghsa => logsLower.includes(ghsa.toLowerCase()))
}

/**
 * Update a PR branch using gh CLI
 * @param {string} repo - Owner/repo
 * @param {number} prNumber - PR number
 * @returns {Promise<void>}
 */
export async function updateBranch(repo, prNumber) {
  try {
    await exec('gh', ['pr', 'update-branch', '--repo', repo, String(prNumber)])
  } catch (err) {
    // gh CLI returns non-zero for conflicts
    if (err.stderr?.includes('conflict') || err.message?.includes('conflict')) {
      throw new Error('conflict')
    }
    throw err
  }
}

/**
 * Filter and sort PRs by status for the update operation
 * @param {Array<object>} prs - PR objects
 * @param {Array<string>} ghsaIds - GHSA IDs to check for
 * @returns {object} Grouped PRs by status
 */
export function categorizePRs(prs, ghsaIds) {
  const result = {
    updated: [],
    skipped: [],
    failed: [],
  }
  
  for (const pr of prs) {
    // Skip if no GHSA IDs to check
    if (!ghsaIds?.length) {
      result.skipped.push({ ...pr, reason: 'no GHSA IDs to check' })
      continue
    }
    
    // PR will be in updated or failed after update attempt
    // For now, just categorize for reporting
    result.skipped.push({ ...pr, reason: 'not yet processed' })
  }
  
  return result
}

export default {
  extractGHSAIds,
  isAdvisoryBranch,
  parseGHSAFromTitle,
  findMergedOverridePRs,
  listOpenPRs,
  getCommitCheckRuns,
  getWorkflowRuns,
  getJobLogs,
  checkAuditStepFailed,
  updateBranch,
  categorizePRs,
}
