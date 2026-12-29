// How Renovate's weekly lock file maintenance PR is recognised, shared by merge-renovate (scripts/mergeRenovate.mjs),
// which merges one once its checks pass, and the weekly dependency-only release (release-check/dependencyCheck.mjs),
// which releases one it merged (W-4587), so the two can never disagree on what one is. No dependencies, so the release
// check still runs without an install.

/** Renovate's own status: the update's release is older than minimumReleaseAge. Renovate never clears it on lock file maintenance. */
export const STABILITY = 'renovate/stability-days'

/** What the `sites` ruleset requires of every site PR (site-checks.yml): GitHub Actions runs that must succeed. */
export const SITE_REQUIRED = ['ci / ci-site', 'axe / axe']

// Lock file maintenance (base.json lockFileMaintenance): one title, one branch, one table row.
export const TITLE_LOCKFILE = /^chore\(deps\): lock file maintenance$/
export const LOCKFILE_BRANCH = 'renovate/lock-file-maintenance'
export const LOCKFILE_ROW = /^\|\s*lockFileMaintenance\s*\|\s*All locks refreshed\s*\|\s*$/

/** A table row's cells, without the leading and trailing pipes. Renovate's cells hold links and badges, never a pipe. */
export const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())

/** A header cell's text: "[Age](https://…)" → "Age". */
export const headerText = (cell) => cell.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()

/**
 * Why a lock file maintenance PR's body isn't Renovate's, or null when it is: an update table (Update | Change) whose
 * only row is "lockFileMaintenance | All locks refreshed". Fails closed: anything else is a problem.
 * @param {string | null | undefined} body
 * @returns {string | null}
 */
export function lockfileProblem(body) {
  if (!body) return "its update can't be classified: its body is empty"
  if (/PR body was truncated/i.test(body)) return "its update can't be classified: its body was truncated"
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex((l) => l.trim().startsWith('|') && cells(l).map(headerText).join('|') === 'Update|Change')
  if (start === -1) return 'its body has no lock file maintenance table (Update | Change)'
  if (!/^\|?\s*:?-{3,}/.test(lines[start + 1] ?? '')) return 'its update table has no header separator'
  const rows = []
  for (let i = start + 2; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(lines[i])
  if (rows.length !== 1 || !LOCKFILE_ROW.test(rows[0])) {
    return 'its update table isn\'t Renovate\'s one lock file maintenance row ("lockFileMaintenance | All locks refreshed")'
  }
  return null
}
