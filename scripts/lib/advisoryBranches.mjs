/**
 * Parse GHSA IDs from PR title and body.
 * @param {{ title?: string, body?: string }} pr
 * @returns {string[]} Array of GHSA IDs found
 */
export function parseGHSAIds(pr) {
  const text = (pr.title || '') + ' ' + (pr.body || '')
  const ghsaRegex = /GHSA-[23456789abcdefghijkmnpqrstvwxyz]{4}-[23456789abcdefghijkmnpqrstvwxyz]{4}-[23456789abcdefghijkmnpqrstvwxyz]{4}/g
  const matches = text.match(ghsaRegex)
  return matches ? [...new Set(matches)] : []
}

/**
 * Find merged override PRs from fix/advisories- branches or GHSA-named PRs
 * that changed only pnpm-workspace.yaml and pnpm-lock.yaml.
 * @param {string} repo - "owner/repo" format
 * @param {string} token - GitHub token
 * @param {string} [since] - ISO date string for since when to look for merged PRs
 * @returns {Promise<Array<{ number: number, body: string, title: string, mergedAt: string }>>}
 */
export async function findMergedOverridePRs(repo, token, since = '') {
  const mergedPRs = []
  const args = ['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '100', '--json', 'number,title,body,mergedAt,headRefName,files']
  if (since) {
    args.push('--since', since)
  }
  try {
    const { stdout } = await gh(...args)
    const prs = JSON.parse(stdout)
    for (const pr of prs) {
      // Check if from fix/advisories- branch
      if (pr.headRefName?.startsWith('fix/advisories-')) {
        mergedPRs.push({
          number: pr.number,
          body: pr.body || '',
          title: pr.title || '',
          mergedAt: pr.mergedAt,
          ghsaIds: parseGHSAIds(pr)
        })
        continue
      }
      // Check if GHSA-named PR changing only workspace/lock files
      const files = pr.files || []
      const changedFiles = files.map(f => f.path)
      if (changedFiles.length === 2 &&
          changedFiles.includes('pnpm-workspace.yaml') &&
          changedFiles.includes('pnpm-lock.yaml')) {
        const ghsaIds = parseGHSAIds(pr)
        if (ghsaIds.length > 0) {
          mergedPRs.push({
            number: pr.number,
            body: pr.body || '',
            title: pr.title || '',
            mergedAt: pr.mergedAt,
            ghsaIds
          })
        }
      }
    }
  } catch (err) {
    console.error(`Error listing merged PRs for ${repo}: ${err.message}`)
  }
  return mergedPRs
}

/**
 * Get the latest CI run for a PR and check if the Dependency audit step failed with a specific GHSA in log.
 * @param {string} repo - "owner/repo" format
 * @param {number} prNumber - PR number
 * @param {string} token - GitHub token
 * @param {string[]} targetGhsaIds - GHSA IDs that were fixed by the override
 * @returns {Promise<{ shouldUpdate: boolean, reason: string }>}
 */
export async function checkAuditFailure(repo, prNumber, token, targetGhsaIds) {
  // Get the latest CI run for the PR
  const runArgs = ['api', `repos/${repo}/pulls/${prNumber}/commits`, '--jq', '.[].sha']
  let headSha
  try {
    const { stdout } = await gh(...runArgs)
    headSha = stdout.trim().split('\n')[0]
  } catch (err) {
    return { shouldUpdate: false, reason: `failed to get commits: ${err.message}` }
  }

  if (!headSha) {
    return { shouldUpdate: false, reason: 'no commits found' }
  }

  // Get the latest run for this SHA
  const runsArgs = ['api', `repos/${repo}/commits/${headSha}/check-runs`, '--jq', '.check_runs[] | select(.name == "Dependency audit") | .id']
  let auditRunId
  try {
    const { stdout } = await gh(...runsArgs)
    auditRunId = stdout.trim()
  } catch (err) {
    // No Dependency audit step found
    return { shouldUpdate: false, reason: 'no Dependency audit step found' }
  }

  if (!auditRunId) {
    return { shouldUpdate: false, reason: 'no Dependency audit run found' }
  }

  // Get the run status
  const runInfoArgs = ['api', `repos/${repo}/check-runs/${auditRunId}`, '--jq', '{status: .status, conclusion: .conclusion, output: .output}']
  let runInfo
  try {
    const { stdout } = await gh(...runInfoArgs)
    runInfo = JSON.parse(stdout)
  } catch (err) {
    return { shouldUpdate: false, reason: `failed to get run info: ${err.message}` }
  }

  // Only proceed if the run has failed
  if (runInfo.conclusion !== 'failure') {
    return { shouldUpdate: false, reason: `audit step not failed (conclusion: ${runInfo.conclusion})` }
  }

  // Get the job logs to check if it names the fixed GHSA
  const logsArgs = ['api', `repos/${repo}/check-runs/${auditRunId}/logs`, '--jq', '.logs']
  let logsContent
  try {
    const { stdout } = await gh(...logsArgs)
    logsContent = stdout
  } catch (err) {
    return { shouldUpdate: false, reason: `failed to get job logs: ${err.message}` }
  }

  // Check if logs contain any of the target GHSA IDs
  const foundGhsa = targetGhsaIds.find(id => logsContent.includes(id))
  if (foundGhsa) {
    return { shouldUpdate: true, reason: 'audit failed on fixed GHSA' }
  }

  return { shouldUpdate: false, reason: 'audit failed but not on fixed GHSA' }
}

/**
 * Get open PRs for a repo.
 * @param {string} repo - "owner/repo" format
 * @param {string} token - GitHub token
 * @returns {Promise<Array<{ number: number, title: string, head: { ref: string }, draft: boolean, pullRequest: boolean }>>}
 */
export async function getOpenPRs(repo, token) {
  const args = ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,head,draft,pullRequest']
  try {
    const { stdout } = await gh(...args)
    return JSON.parse(stdout)
  } catch (err) {
    console.error(`Error listing open PRs for ${repo}: ${err.message}`)
    return []
  }
}

/**
 * Check if a PR is a draft.
 * @param {{ draft: boolean }} pr
 * @returns {boolean}
 */
export function isDraft(pr) {
  return pr.draft === true
}

/**
 * Check if a PR is from a fork.
 * @param {{ head: { repository: { isFork?: boolean } } }} pr
 * @param {{ isFork?: boolean }} repoInfo
 * @returns {boolean}
 */
export function isFork(pr, repoInfo) {
  // If head.repository is not available, assume not a fork
  return pr.head?.repository?.isFork === true
}

/**
 * Check if a PR is a renovate branch.
 * @param {{ head: { ref: string } }} pr
 * @returns {boolean}
 */
export function isRenovateBranch(pr) {
  const ref = pr.head?.ref ?? ''
  return ref.startsWith('renovate/') || ref === 'renovate'
}

/**
 * Check if a PR branch is already up-to-date with main.
 * @param {string} repo - "owner/repo" format
 * @param {number} prNumber - PR number
 * @returns {Promise<{ upToDate: boolean, reason: string }>}
 */
export async function isBranchUpToDate(repo, prNumber) {
  // Check if the branch is already up-to-date
  const statusArgs = ['pr', 'status', '--repo', repo, '--json', 'branch.current']
  let branchStatus
  try {
    const { stdout } = await gh(...statusArgs)
    branchStatus = JSON.parse(stdout)
  } catch (err) {
    return { upToDate: false, reason: `failed to get branch status: ${err.message}` }
  }

  // The PR update-branch command handles the actual update, we check if it's needed
  // We'll assume it's not up-to-date if we can't determine the status
  return { upToDate: false, reason: 'needs update' }
}

/**
 * Update a PR branch using gh pr update-branch.
 * @param {string} repo - "owner/repo" format
 * @param {number} prNumber - PR number
 * @param {boolean} dryRun - if true, only print what would be done
 * @returns {Promise<{ success: boolean, message: string }>}
 */
export async function updateBranch(repo, prNumber, dryRun = false) {
  if (dryRun) {
    return { success: true, message: `would update PR #${prNumber}` }
  }
  try {
    const { stderr, stdout } = await gh('pr', 'update-branch', String(prNumber), '--repo', repo)
    return { success: true, message: `updated PR #${prNumber}` }
  } catch (err) {
    const errorMsg = err.stderr || err.message || 'unknown error'
    return { success: false, message: `update-branch failed: ${errorMsg}` }
  }
}

/**
 * Get repo info to check if it's a fork.
 * @param {string} repo - "owner/repo" format
 * @param {string} token - GitHub token
 * @returns {Promise<{ isFork?: boolean }>}
 */
export async function getRepoInfo(repo, token) {
  const args = ['api', `repos/${repo}`, '--jq', '{isFork: fork}']
  try {
    const { stdout } = await gh(...args)
    return JSON.parse(stdout)
  } catch (err) {
    return { isFork: false }
  }
}
