// The OpenTofu roots platform plans and applies. Each entry is:
// - root: the directory name
// - account: the AWS account ID its resources live in (all live resources in 243891826043, preview in 798070830797)
// - offline: true for a root planned against its last applied state with no provider credentials (the AI gateway tunnel and Access app in another Cloudflare account)
// - parallelism: how many resources its plan refreshes at once (OpenTofu's default is 10)
// - refresh: false to plan it against its last applied state without re-reading live settings (drift shows in apply.yml's plan on every merge)

// The roots that go into the default list in ci-tofu.yml and the PR diff filter.
export const PR_ROOTS = [
  { root: 'tofu', account: '243891826043' },
  { root: 'aws/live', account: '243891826043', parallelism: 30, refresh: false },
  { root: 'aws/live-dns', account: '243891826043' },
  { root: 'aws/live-mail', account: '243891826043' },
  { root: 'aws/live-apps', account: '243891826043', parallelism: 30 },
  { root: 'aws/preview', account: '798070830797' },
]

// The account that holds aws/live, aws/live-dns, aws/live-mail, and aws/live-apps (the live resources).
export const LIVE_ACCOUNT = '243891826043'
// The account that holds aws/preview (the preview environment).
export const PREVIEW_ACCOUNT = '798070830797'
