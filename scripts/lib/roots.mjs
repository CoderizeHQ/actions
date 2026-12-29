// The OpenTofu roots that ci-tofu.yml plans: which directory each root lives in, its AWS account, and optional
// settings. platform-checks.yml runs ci-tofu.yml at v1, so a PR can't change this file's definitions until after it
// merges; the default list is what every PR's select job falls back to.
//
// A root's parallelism (default 10, OpenTofu's) controls how many resources its plan refreshes at once. aws/live
// (about 1,700 resources) and aws/live-apps (about 460) run 30 at a time, to match platform's apply.yml and absorb
// CloudFront's and CloudWatch's throttling bursts without the extra 3-4 minutes a parallelism of 10 would add to each
// PR's checks. Every other root keeps the default.
//
// A root's refresh (default true) controls whether plan re-reads every resource's live state. aws/live (the site
// resources, out of the terraform-aws-github repository: platform #375) keeps refresh false so a PR's plan doesn't
// spend 4 minutes reading every resource: its drift still shows in apply.yml's plan on every merge. The same is true
// for every root that plans against its last applied state (offline or with refresh false).
//
// A root is "offline" if it is planned against its last applied state with no provider credentials, because its
// settings live in another Cloudflare account. The AI gateway's tunnel and Access app, in the preview account, are
// offline. A root that is offline cannot have data sources: those require live credentials.

// The accounts that host each root's resources: the live account for platform's own infrastructure, the preview
// account for the AI gateway's tunnel and Access app in another Cloudflare account.
const ACCOUNTS = Object.freeze({ live: '243891826043', preview: '798070830797' })

// The roots: tofu (the repository configuration in platform), aws/live (the site resources, out of
// terraform-aws-github), aws/live-dns (the search verification, no_mail and forward records, out of aws/live), aws/live-mail
// (the SES identities, forms, notify and the SES config sets, out of aws/live), aws/live-apps (the apps' and ops
// resources, out of aws/live), aws/preview (the AI gateway's tunnel and Access app in another Cloudflare account).
const ROOTS = Object.freeze([
  { root: 'tofu', account: ACCOUNTS.live },
  { root: 'aws/live', account: ACCOUNTS.live, parallelism: 30, refresh: false },
  { root: 'aws/live-dns', account: ACCOUNTS.live },
  { root: 'aws/live-mail', account: ACCOUNTS.live },
  { root: 'aws/live-apps', account: ACCOUNTS.live, parallelism: 30 },
  { root: 'aws/preview', account: ACCOUNTS.preview, offline: true },
])

// The file paths that belong to each root, relative to the repository root, used by applyRoots.mjs to map changed
// files to the roots they affect.
//
// A path matches a root if it starts with the root's prefix. For example, a change to aws/live/main.tf affects
// aws/live, and a change to tofu/modules/github/main.tf affects tofu. A path that matches no root is ignored.
//
// The order matters: the first root whose prefix matches a path is the one that affects it. This means a root with a
// more specific prefix must come before a root with a more general prefix. For example, aws/live-apps must come
// before aws/live, because aws/live-apps/modules is more specific than aws/live/modules.
const ROOT_PREFIXES = Object.freeze({
  tofu: 'tofu/',
  'aws/live': 'aws/live/',
  'aws/live-dns': 'aws/live-dns/',
  'aws/live-mail': 'aws/live-mail/',
  'aws/live-apps': 'aws/live-apps/',
  'aws/preview': 'aws/preview/',
})

// The roots sorted by prefix length, longest first, so a more specific prefix matches before a more general one. For
// example, aws/live-apps/modules is more specific than aws/live/modules, so it must be checked first.
const ROOTS_BY_PREFIX_LEN = Object.freeze([...ROOTS].sort((a, b) => (ROOT_PREFIXES[b.root] ?? '').length - (ROOT_PREFIXES[a.root] ?? '').length))

/**
 * The roots that are affected by a set of changed file paths.
 * @param {string[]} paths the paths relative to the repository root
 * @returns {string[]} the affected root names, in the order they appear in ROOTS
 */
export function selectRoots(paths) {
  const affected = new Set()
  for (const path of paths) {
    for (const root of ROOTS_BY_PREFIX_LEN) {
      const prefix = ROOT_PREFIXES[root.root]
      if (prefix && (path === root.root || path.startsWith(prefix))) {
        affected.add(root.root)
        break
      }
    }
  }
  return ROOTS.filter((r) => affected.has(r.root)).map((r) => r.root)
}

/**
 * Whether a root is offline: planned against its last applied state with no provider credentials.
 * @param {{ root: string, account: string, offline?: boolean, parallelism?: number, refresh?: boolean }} root
 */
export function isOffline(root) {
  return root.offline === true
}

/**
 * Whether a root keeps refresh false: planned against its last applied state without re-reading live settings.
 * @param {{ root: string, account: string, offline?: boolean, parallelism?: number, refresh?: boolean }} root
 */
export function isRefreshFalse(root) {
  return root.refresh === false
}

/**
 * The parallelism for a root: how many resources its plan refreshes at once.
 * @param {{ root: string, account: string, offline?: boolean, parallelism?: number, refresh?: boolean }} root
 */
export function getParallelism(root) {
  return root.parallelism ?? 10
}

/**
 * The default roots configuration, as a JSON string for GitHub Actions inputs.
 * @returns {string} the JSON representation of ROOTS
 */
export function defaultRoots() {
  return JSON.stringify(ROOTS, null, 2)
}
