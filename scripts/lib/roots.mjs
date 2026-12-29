// The OpenTofu roots this repo manages: each entry's "root" is the directory name, "account"
// is the AWS account it lives in, "parallelism" is OpenTofu's parallelism (default 10) for
// its plan refresh, "refresh" is whether to re-read every resource (true, default) or plan
// against its last applied state (false, faster for large roots), and "offline" is true for
// a root planned without provider credentials against its last applied state.

export const ROOTS = [
  { root: 'tofu', account: '243891826043' },
  { root: 'aws/live', account: '243891826043', parallelism: 30, refresh: false },
  { root: 'aws/live-dns', account: '243891826043' },
  { root: 'aws/live-mail', account: '243891826043' },
  { root: 'aws/live-apps', account: '243891826043', parallelism: 30 },
  { root: 'aws/preview', account: '798070830797' },
]

// The roots to plan on platform PRs: never accounts, government or home, only the roots
// that have their directories checked out. The other roots are planned by platform's apply.yml
// on every main merge, not by platform PRs.
export const PR_ROOTS = ROOTS

// Whether a file path (a repo-relative path, no leading slash) touches a root: true if the
// file is in the root's directory or in a subdirectory. Used by applyRoots.mjs to decide
// which roots a PR affects.
export function touchesRoot(path, root) {
  const prefix = root.root + '/'
  return path === root.root || path.startsWith(prefix)
}

// The roots to plan on platform PRs, filtered by the files the PR touches. The files
// argument is an array of repo-relative paths, no leading slashes. Returns a new array
// of root entries, each keeping its account, parallelism, refresh and offline keys.
export function selectRoots(files, roots = PR_ROOTS) {
  const selected = []
  for (const root of roots) {
    const touches = files.some((f) => touchesRoot(f, root))
    if (touches) selected.push({ ...root })
  }
  return selected
}
