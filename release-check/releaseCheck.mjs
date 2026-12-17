// The `release` check for a version tag (plan, Phase 1 hard gate; release.yml runs it before every publish to live).
// A release passes only if:
// - its GitHub release was made by the coderizehq-release App;
// - the tagged commit is the squash of a merged release-please-- PR the release App opened;
// - James approved that PR: his GitHub review at its head commit, or (B375, fleet policy, James 2026-12-17) his Approve
//   on the work ledger's Releases page, which shows here as the PR merged by the release App itself;
// - the PR changed only CHANGELOG.md, .release-please-manifest.json and the `version` line of package.json.
// A release PR merged through James's bypass without an approval is refused on purpose.
//
// Why the release App's merge counts as James's approval: the App only ever merges a PR in platform's
// release-approvals job (platform scripts/releaseApprovals.mjs), which acts only on a release_approval message from
// the ledger's own AWS role, sent when James approves that PR on the Releases page, and merges it with
// `gh pr merge --match-head-commit` at the head he approved, never past a required check (the release App bypasses
// only the review rulesets, for pull requests). Release Please itself opens and tags release PRs but never merges one.
// A merge by the App is still refused if James's latest review at the head asks for changes.

export const JAMES_ID = 74272118 // GilbertJames
export const RELEASE_BOT_ID = 356725100 // coderizehq-release[bot]
/** The approver a release merged by the release App on James's ledger approval is recorded under (B375). */
export const LEDGER_APPROVER = 'GilbertJames (work ledger, merged by coderizehq-release[bot])'

import { gh, ghAll } from '../scripts/lib/github.mjs'

const RELEASE_FILES = new Set(['CHANGELOG.md', '.release-please-manifest.json', 'package.json'])

/**
 * @param {{ sha: string,
 *   release: { authorId: number } | null,
 *   pr: { merged: boolean, mergeSha: string, authorId: number, headRef: string, headSha: string,
 *     mergedById?: number | null } | null,
 *   reviews: { userId: number, state: string, commitId: string }[],
 *   files: { name: string, patch?: string }[] }} facts
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function decide(facts) {
  const reasons = []
  if (!facts.release) reasons.push('no GitHub release for this tag')
  else if (facts.release.authorId !== RELEASE_BOT_ID) reasons.push('the release was not made by the release App')

  const pr = facts.pr
  if (!pr) reasons.push('the commit is not the merge of a pull request')
  else {
    if (!pr.merged || pr.mergeSha !== facts.sha) reasons.push('the commit is not the merge of that pull request')
    if (pr.authorId !== RELEASE_BOT_ID) reasons.push('the pull request was not opened by the release App')
    if (!pr.headRef.startsWith('release-please--')) reasons.push('the pull request is not a Release Please PR')
    const approval = approvalOf(facts)
    if (!approval) reasons.push('James did not approve the release PR at its head commit')
  }

  for (const f of facts.files) {
    if (!RELEASE_FILES.has(f.name)) reasons.push(`unexpected file in the release PR: ${f.name}`)
    else if (f.name === 'package.json' && !onlyVersionChanged(f.patch)) {
      reasons.push('package.json changed more than its version')
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * How James approved the release PR, or null: 'review' (his latest GitHub review at its head is APPROVED) or 'ledger'
 * (B375: the release App merged it, which it does only on his ledger approval, and his latest review at the head, if
 * any, doesn't ask for changes).
 * @param {{ pr: { headSha: string, mergedById?: number | null } | null, reviews: { userId: number, state: string, commitId: string }[] }} facts
 * @returns {'review' | 'ledger' | null}
 */
export function approvalOf({ pr, reviews }) {
  if (!pr) return null
  const latest = reviews.filter((r) => r.userId === JAMES_ID && r.commitId === pr.headSha).at(-1)?.state
  if (latest === 'APPROVED') return 'review'
  if (pr.mergedById === RELEASE_BOT_ID && latest !== 'CHANGES_REQUESTED') return 'ledger'
  return null
}

/** @param {string | undefined} patch */
export function onlyVersionChanged(patch) {
  if (!patch) return false
  const changed = patch.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l))
  return changed.length > 0 && changed.every((l) => /^[+-]\s*"version":\s*"[^"]+",?\s*$/.test(l))
}

/**
 * Reads the facts for one tag (or commit) from GitHub's API and decides. The merge commit comes from the API, not
 * from git history, since a squash merge records it there.
 * @returns {Promise<{ ok: boolean, reasons: string[], sha: string, tag: string, pr: number | null, approver: string | null }>}
 */
export async function checkRelease(token, repo, ref) {
  const commit = await gh(token, `/repos/${repo}/commits/${encodeURIComponent(ref)}`)
  if (!commit) throw new Error(`no commit for ${ref}`)
  const sha = commit.sha
  const tag = ref.replace(/^refs\/tags\//, '')
  const release = await gh(token, `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
  const pulls = (await gh(token, `/repos/${repo}/commits/${sha}/pulls`)) ?? []
  const pull = pulls.find((p) => p.merge_commit_sha === sha) ?? null

  let reviews = []
  let files = []
  let mergedById = null
  if (pull) {
    reviews = await ghAll(token, `/repos/${repo}/pulls/${pull.number}/reviews`)
    files = await ghAll(token, `/repos/${repo}/pulls/${pull.number}/files`)
    // Who merged it is only on the pull request itself, not in the commit's list of pulls.
    mergedById = (await gh(token, `/repos/${repo}/pulls/${pull.number}`))?.merged_by?.id ?? null
  }

  const facts = {
    sha,
    release: release ? { authorId: release.author?.id } : null,
    pr: pull
      ? {
          merged: Boolean(pull.merged_at),
          mergeSha: pull.merge_commit_sha,
          authorId: pull.user?.id,
          headRef: pull.head.ref,
          headSha: pull.head.sha,
          mergedById,
        }
      : null,
    reviews: reviews.map((r) => ({ userId: r.user?.id, state: r.state, commitId: r.commit_id })),
    files: files.map((f) => ({ name: f.filename, patch: f.patch })),
  }
  const result = decide(facts)
  const how = approvalOf(facts)
  const review = reviews.filter((r) => r.user?.id === JAMES_ID && r.commit_id === pull?.head.sha).at(-1)
  const approver = how === 'review' ? review.user.login : how === 'ledger' ? LEDGER_APPROVER : null
  return { ...result, sha, tag, pr: pull?.number ?? null, approver }
}

async function main() {
  const { GH_TOKEN: token, REPO: repo, REF: ref } = process.env
  if (!token || !repo || !ref) throw new Error('GH_TOKEN, REPO and REF must be set')
  const result = await checkRelease(token, repo, ref)
  const { sha, tag } = result

  if (result.ok) console.log(`release ${tag} (${sha}) accepted`)
  else {
    for (const r of result.reasons) console.log(`::error::${r}`)
    console.log(`release ${tag} (${sha}) refused`)
    process.exit(1)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
