# actions

Shared GitHub Actions workflows for CoderizeHQ repos: the checks every repo runs (`ci-site`, `ci-node`, `ci-tofu`,
`axe`), `deploy-preview` and `release` for sites, `build-app-image` and `deploy-app` for apps on the app
server, `tag-app-release` for an app that pulls its release from ECR on x86-64 (Unraid), `android-build` and
`android-release` for the mobile games, and `publish-downloads` for an app's release downloads. Repos call them at the
moving `v1` tag, which moves only after canary sites
pass. Plan: https://claude.ai/artifact/6E29RvZEoYpcNBBEDRc4gP (fresh start plan v2.0, Phase 3). Site facts, role names,
the storage layout and the manifest format come from platform's site contract.

## Why this repo is public

CoderizeHQ repos are private except two: `packages` (public so npm can show provenance) and this one, which stays
public on purpose (James's call, C1072, 2026-11-16):

- **The workflows need it.** Every shared workflow checks out `CoderizeHQ/actions` partway through a run, with the
  caller's own `GITHUB_TOKEN`, to load its scripts at the same version as the workflow: axe, ci-node, ci-site,
  ci-tofu, deploy-preview and release. A caller's token can read a public repo but not another private one. Making
  this repo private would break every site's CI, deploys and releases, and platform's plans. The fixes are worse:
  - a read credential for this repo in every caller, which would put an App key within reach of PR code;
  - or a redesign. A static `uses:` can't pin the scripts to the workflow's own version.
- **Nothing in it is secret.** It holds workflow code, scripts and gitleaks rules: no keys, no tokens, no client
  data. Roles and secrets are named, never stored. Each AWS role these workflows use trusts only its own workflow
  file here at `v1` (`job_workflow_ref`), run from a named CoderizeHQ repo (org and repo ids, on `main`; platform's
  `aws/trust/`), so a copy of this repo elsewhere gets nothing.
- **It's kept safe by:**
  - the `protected` ruleset: changes only by reviewed PR, the review gate, and James's approval;
  - the `tags` ruleset: only the release App moves `v1`;
  - gitleaks on every PR;
  - Renovate's pins: third-party actions by commit SHA.
- **The public `packages` repo uses the same checks,** which also requires this repo to be readable.

Revisit this only if GitHub lets a private repo's workflows check out another private repo in the same org with the
caller's token.

## Workflows

Each runs on `vars.RUNNER_LABEL` (the org variable that moves every repo between the runner VM and GitHub-hosted
runners), falling back to `ubuntu-26.04`, except the Android workflows and `publish-downloads`, which name GitHub-hosted
`ubuntu-26.04` literally (STANDARDS.md 6; Android builds and releases, and Release downloads, below). Scripts live in `scripts/` and `release-check/`; a workflow asks GitHub which
commit of itself the run uses (the run's `referenced_workflows`) and loads its scripts from that same commit, so a site
pinned to `v1.2.3` runs `v1.2.3`'s scripts. Jobs that do that need `actions: read` from the caller. Jobs run Node 26
(`runtime: node@26`), the LTS line STANDARDS.md 3 names.

The checks reach PRs through platform's rulesets ("Require workflows to pass"), not through each repo's own workflow
files, so a PR can't change or skip them: the `sites` ruleset runs `site-checks.yml` and the `platform` ruleset runs
`platform-checks.yml`, both from this repo at `refs/tags/v1`. GitHub runs them in the PR's repo, with that repo's
secrets. Each wrapper calls the shared workflows at `@v1` by full name, so job names (`ci / ci-site`, `axe / axe`) and
OIDC claims (`job_workflow_ref` `…/ci-tofu.yml@refs/tags/v1`) are the same as when a repo calls them itself. Because
rulesets pin `v1`, **every file a ruleset names must exist on `v1` before the ruleset that names it is applied**: a
required workflow that isn't there blocks every PR it covers.

| Workflow | Called by | Inputs | Caller grants | Trust it relies on |
| --- | --- | --- | --- | --- |
| `site-checks.yml` | the `sites` ruleset, every site PR | none (a ruleset workflow takes none) | (sets its own) | Calls `ci-site` and `axe`; skips itself on this repo's own PRs. Passes the site repo's `SITE_SEARCH` variable (set only by platform's tofu) to `ci-site` as `search`, and its `SITE_URL` variable as `site-url` only when `SITE_SEARCH` is `delisted` |
| `platform-checks.yml` | the `platform` ruleset, every platform PR | none | (sets its own) | Calls `ci-tofu` with platform's two read-only secrets, by name |
| `ci-site.yml` | `site-checks.yml`; platform's `app-checks.yml` per package site | `build-dir` (`dist`), `package` (empty), `indexed` (`true`), `search` (empty; `delisted` is the SEO check's delisted mode), `site-url` (empty; the site's https origin, required in delisted mode and ignored in the others) | `contents: read`, `actions: read` | Required by the `sites` ruleset ("ci / ci-site"). Lockfile changes without package.json pass only for Renovate's App on `renovate/**` |
| `ci-node.yml` | a Node repo's ci.yml (this repo's own `ci.yml`, by path) | `test-database` (`false`), `go-version-file` (empty), `lint-workflows` (`false`) | `contents: read`, `actions: read` | None: no AWS, no secrets. `test-database` uses a CI-only Postgres with no password |
| `axe.yml` | `site-checks.yml`; platform's `app-checks.yml` per package site | `build-dir` (`dist`), `package` (empty), `min-pages` (1), `pages-per-template` (3; 0 scans every page) | `contents: read`, `actions: read` | Required by the `sites` ruleset ("axe / axe"). No AWS, no secrets. Runs the PR's code |
| `deploy-preview.yml` | site, push to main; a site's rebuild workflow (Content rebuilds); a site's refresh and release workflows (Data refreshes) | `site`, `build-dir` (`dist`), `package` (empty), `max-delete-share` (`0.25`), `rebuild-commit` (empty; the rebuild and refresh workflows only), `refresh-lockfile-sha256` (empty; a data refresh's store only), `leave-preview` (`false`; a preview-feed site's store only), `preview-feed-lockfile-sha256` (empty; a preview feed's publish only), `account` (`live`; `government` for a government site) | `contents: read`, `actions: read`, `id-token: write` | `coderizehq-preview-deploy-<site>` trusts only this file at `v1`/`v1.*`, from the site repo's main, and (for a refresh site's release storing its refresh) its version tags; `notify` uses `coderizehq-notify-send` (Notifications) |
| `release.yml` | site, version tag or weekly on main; a site's rebuild and refresh workflows | `site`, `max-delete-share` (`0.25`), `deployment` (`live`), `check-only`, `refresh` (`false`), `refresh-results` (empty), `account` (`live`; `government` for a government site); outputs `publish`, `commit`, `refreshable` | `contents: read`, `pull-requests: read`, `checks: read`, `statuses: read`, `actions: read`, `deployments: write`, `id-token: write` | `coderizehq-live-publish-<site>` trusts only this file at `v1`/`v1.*`, in the `release` environment, from a version tag or main; `notify` uses `coderizehq-notify-send` |
| `rebuild-target.yml` | a site's rebuild or refresh workflow (Content rebuilds, Data refreshes) | `site`, `deployment` (`live`); output `commit` | `contents: read`, `pull-requests: read`, `checks: read`, `statuses: read`, `actions: read`, `deployments: read` | None: no AWS, no writes. Finds the commit a content rebuild or data refresh builds |
| `refresh-build.yml` | a site's refresh and release workflows (Data refreshes) | `site`, `package` (empty), `build-dir` (`dist`), `commit`, `environment`, `secret-names`, `artifact-name` (`site-build`; `preview-feed-build` for a preview feed); output `lockfile-sha256`; `secrets: inherit` | `contents: read` | None: no AWS (no `id-token`), stores nothing. The only job a site's feed secrets reach, from its refresh environment, and only its build step |
| `build-app-image.yml` | an app repo, every PR and push to main | `app`, `package`, `entry`, `platforms` (`linux/arm64`; `linux/arm64,linux/amd64` also builds an amd64 image) | `contents: read`, `actions: read`, `id-token: write` | Builds the app's linux/arm64 image without Docker (crane on a pinned Node base); on main, `coderizehq-app-build-<app>` pushes it to ECR tagged with the commit. With `linux/amd64` the same layer also goes on the base image's amd64 variant (the workspace must install `x64` packages, or `current` on the x64 runner), pushed as `<sha>-amd64`. That role trusts only this file at `v1`/`v1.*`, from the app repo's main (platform `docs/apps.md`) |
| `deploy-app.yml` | an app repo, version tag or main | `app` | `contents: read`, `actions: read`, `id-token: write` | `coderizehq-app-deploy-<app>` trusts only this file at `v1`/`v1.*`, in the `release` environment, from a version tag or main; it may only run the app's own deploy document on the app server, read and tag its own ECR repository, and find the server |
| `tag-app-release.yml` | an app on x86-64 (Unraid), version tag | `app` | `contents: read`, `actions: read`, `id-token: write` | Deploys nothing: waits, as deploy-app does, for the tagged commit's `<sha>-amd64` image (build-app-image with `linux/amd64`), then tags it `vX.Y.Z-amd64`; a tag already there is kept. `coderizehq-app-release-<app>` (platform makes it) trusts only this file at `v1`/`v1.*`, in the `release` environment, from a version tag, and may only read and tag images in its own ECR repository (`ecr:DescribeImages`, `ecr:BatchGetImage`, `ecr:PutImage`) |
| `android-build.yml` | a mobile game's `android.yml`: pull requests, pushes that touch the native files, version tags, manual runs | `app-directory` (`.`), `build-script` (`build`), `build-number` (`0`; 1 to 99 for a branch test upload), `emulator` (`false`), `emulator-api-level` (`36`); outputs `version-name`, `version-code`, `aab-artifact` | `contents: read` | None: no AWS, no secrets, no `id-token`. Runs the repo's code on GitHub-hosted `ubuntu-26.04` with JDK 21: the web build, `cap sync android`, Gradle lint, unit tests, a debug APK and the unsigned AAB, uploaded as `android-debug-apk` and `android-release-aab` |
| `android-release.yml` | a mobile game's `android.yml`, after `android-build`, from a version tag or a manual branch run | `package-name` (required), `artifact-name` (`android-release-aab`), `workload-identity-provider` and `service-account` (empty: the variables `PLAY_WIF_PROVIDER` and `PLAY_SERVICE_ACCOUNT`); the variable `PLAY_UPLOAD_CERT_SHA256` | `id-token: write` | `coderizehq-play-upload-<repo>` trusts only this file at `v1`/`v1.*`, in the game repo's `play` environment, from a version tag or a branch, never a pull request, and may only read that game's two upload key parameters (platform `aws/live/play-upload.tf`). Runs none of the repo's code; uploads to the internal track only |
| `publish-downloads.yml` | an app with release downloads (platform's `downloads.yml` for `aws.media.downloads`), version tag | `app`, `scripts` (both required), `working-directory` (`.`), `go-version-file` (empty), `apt-packages` (empty), `version-env` (`RELEASE_VERSION`), `dist-directory` (`dist`); output `version` | `contents: read`, `id-token: write` | Two jobs on GitHub-hosted `ubuntu-26.04`, from a `vX.Y.Z` tag only. `build` runs the repo's code with no credentials and uploads the files `SHA256SUMS.txt` names. `upload` runs none of it: in the `release` environment it checks them against `SHA256SUMS.txt`, then `coderizehq-app-downloads-<app>`, which trusts only this file at `v1`/`v1.*`, in that environment, from a `v*` tag, puts them under `releases/<version>/` and `latest/` of `coderizehq-app-<app>-media` and clears `/latest/*` on its distribution; no read, list or delete (platform `aws/live/app-downloads.tf`) |
| `merge-renovate.yml` | a site repo's `workflow_run` on `site-checks` completing, for `renovate/` branches (Merging Renovate's PRs) | `extra-checks` (none; `ci / ci-site`, `axe / axe` and `renovate/stability-days` are always required); no secrets: the merge job reads `MERGE_APP_CLIENT_ID` and `MERGE_APP_KEY` from the caller's `main`-only `renovate-merge` environment | `contents: read`, `actions: read`, `pull-requests: read`, `checks: read`, `statuses: read` | No AWS. Decides on the run's own read-only token; only a yes mints the merge App's token, for the caller repo alone with `contents: write` and `pull-requests: write`, which squash-merges the Renovate minor or patch (or lock file maintenance) lockfile PR pinned to the decided head SHA. Never checks out the PR. Inert until the App exists and is a bypass actor on the `sites` ruleset |
| `ci-tofu.yml` | `platform-checks.yml` | `roots` (platform's six: `tofu`, `aws/live` planned at `-parallelism=30`, `aws/live-dns`, `aws/live-mail`, `aws/live-apps` planned at `-parallelism=30` and `aws/preview`; a root whose directory isn't in the commit is skipped); secrets `CLOUDFLARE_READ_TOKEN`, `PLATFORM_READ_APP_KEY` and the caller's variable `PLATFORM_READ_APP_CLIENT_ID` (all optional; `platform-checks.yml` passes only the Cloudflare token, and the `tofu` root is planned with the run's own token) | `contents: read`, `actions: read`, `id-token: write`, `pull-requests: write` | `coderizehq-infra-plan` in each account trusts only this file at `v1`/`v1.*`, from platform's PRs; it reads state and never writes or locks it |

Role ARNs are always derived from `site` (`arn:aws:iam::798070830797:role/coderizehq-preview-deploy-<site>`,
`arn:aws:iam::243891826043:role/coderizehq-live-publish-<site>`), and for a government site from `account` too
(`arn:aws:iam::355600359887:role/coderizehq-live-publish-<site>`; Government sites, below); no workflow takes an ARN as
an input. `site` must be 1 to 38 of `a-z`, `0-9` and `-` (the role names must fit IAM's 64 characters).

### ci-site

In this order, so nothing from the site runs before the checks on its committed files:

1. the PR title is a Conventional Commit (`scripts/prTitle.mjs`; pull requests only);
2. gitleaks over the full history, with `config/gitleaks.toml` (gitleaks' defaults plus the fleet's extra rules; a
   repo's `.gitleaksignore` clears false positives);
3. a lockfile change needs a package.json change, unless it's Renovate's App on a `renovate/**` branch with only
   Renovate's commits (pull requests only);
4. `scripts/packageCheck.mjs`: no floating version specifiers (`latest`, `next`, `*`, `x`, an empty string, or a
   non-registry source; `workspace:`, `catalog:`, `link:`, `file:` are fine) in any package.json, and no
   package-lock.json, npm-shrinkwrap.json or yarn.lock;
5. every package.json in sort-package-json's order (`pnpm dlx sort-package-json@4.1.0 --check`);
6. `scripts/lockfileCheck.mjs`: every pnpm-lock.yaml entry from `registry.npmjs.org` (no tarball, git or folder
   sources) with a sha512 checksum that matches the one the registry publishes for that version, and no `.npmrc`
   registry but npm's;
7. `scripts/auditCheck.mjs`: `pnpm audit` at moderate and above. Ignores go in the repo's `audit-ignore.json`, each
   `{ "id": "GHSA-…", "reason": "…", "expires": "YYYY-MM-DD" }`; an expired one fails, and pnpm's own `auditConfig`
   is refused (it takes no reason or date);
8. `pnpm install --frozen-lockfile`, then Prettier (only with a Prettier config in the repo), ESLint (only with an
   `eslint.config.*`), `pnpm test` (only with a test script) and `pnpm run build`; a missing config or script is
   a notice, not a failure, until the site template (Phase 4) adds them;
9. `scripts/seoCheck.mjs` on the build, in one of three modes. Indexed (the default): robots.txt present, not
   blocking every crawler, naming a sitemap in the build; every sitemap URL https on the host robots.txt names,
   built, indexable and without a trailing slash; one absolute https canonical per indexable page on that host, no
   trailing slash, not the home page's elsewhere; a non-empty, unique `<title>` per page; no internal link with a
   trailing slash. With `indexed: false` (noindex mode: only platform's `app-checks.yml` passes it, for a site whose
   record says `"indexed": false`, from the app repo's `SITE_PACKAGES` variable, which a PR can't change),
   robots.txt must instead disallow every crawler from the whole site and name no sitemap, the build has no
   `sitemap*.xml`, and pages need no canonical (one that is there is still checked); titles and links are checked as
   usual.

   Delisted mode is for a public site leaving search (an indexed site being taken out). `site-checks.yml` passes
   `search` from the site repo's `SITE_SEARCH` Actions variable, which only platform's tofu sets and a PR can't
   change, and the check is delisted only when it is exactly `delisted` (unset or any other value is indexed, with a
   warning for a value that isn't `delisted`). Only then does it also pass `site-url`, from the repo's `SITE_URL`
   variable (the site's https origin, also set only by platform); the SEO check reads it as `DELISTED_SITE_URL` in
   delisted mode alone, so indexed and noindex checks never see it. Delisted mode requires it: with no sitemap, it is
   the only trusted source of the site's host. `search: delisted` with `indexed: false` fails: a site is one or the
   other. In delisted mode:
   - robots.txt must exist, name no sitemap, and let every crawler fetch every URL the live router answers from a
     built page: the page's URL, the object's own key (`/about/index.html`), and each with a trailing slash, which the
     router 301s (`/about/`), and each of those with a query string (`/about?ref=directory` serves the same page)
     and with its segments percent-encoded (`/a%2Bb` serves `a+b/index.html`). Redirect and error pages count too. Crawlers don't agree on how to read robots.txt, so
     `scripts/lib/robots.mjs` passes a URL only when no reading blocks it, and fails where readings differ. A rule run
     is an unbroken run of `Allow`/`Disallow` lines; any other line ends it (a `User-agent`, a blank line, a
     `Crawl-delay`, an unknown or misspelt key), a comment-only line doesn't. A `Disallow` that matches a URL blocks
     it unless an `Allow` in the same run matches it too and is at least as long (the longest rule wins, an `Allow`
     winning a tie), in every comparison crawlers make: the rule as written, as Google's matcher escapes it (never
     decoding: `Allow: /%61bout` doesn't open `/about` for Google), or normalized as RFC 9309 says, against the path
     as a browser sends it. In a rule, `*` matches any run of characters and a final `$` anchors the end of the path.
     A `Disallow` that matches some query (`Disallow: /about?`, `Disallow: /*?`) blocks the page unless an `Allow` at
     least as long opens every query. Keys and values are trimmed of ASCII whitespace only, as Google's parser does,
     so a non-breaking space at the end of an `Allow` stays in it and the `Allow` opens nothing. A `Disallow`
     holding a percent-encoding is also read decoded against the page's path (`Disallow: /a%2Bb` closes `/a+b` in
     some form), and no `Allow` reopens that.
     A `Disallow` only some crawlers read as one (Google's misspellings, a missing colon) stands alone, so no `Allow`
     opens it; rules before the first `User-agent` count; Google's extra `Allow` for `/index.html` is not granted. So
     `Disallow: /` beside `Allow: /` passes and `Disallow: /*` fails: crawlers have to reach each page to see its
     noindex and drop it;
   - the build has no `sitemap*.xml` (in any case);
   - every page the release publishes (`.html` or `.htm`, in any case) except redirect and error pages has a robots
     or googlebot `<meta>` element with noindex in its head, as a browser builds the page (the WHATWG tokenizer and
     tree construction rules as far as the head goes): markup inside an attribute value, a comment, a script, a
     `<template>` (`<template/>` too: HTML ignores the slash), a `<noscript>` or a tag cut off by the end of the page
     doesn't count, and neither does one after the head has ended (`</head>`, `<body>`, or the first element or text
     that doesn't belong in a head) or after any `<svg>` or `<math>`, one inside a template included (foreign content
     tokenizes differently: a CDATA section there is text). The name must be exactly `robots` or `googlebot` (any case), and the content
     holds `noindex` or `none` once character references are decoded. Each page without one is named. Every built
     file is checked on its own, even when two share a URL path (`guide.html` and `guide.html/index.html`, each then
     named by its own key), and only `404.html` and `500.html` themselves are error pages. A page is a
     redirect only when the first meta refresh in its head that a browser acts on (HTML's refresh rules: one whose URL
     doesn't parse or is `javascript:` is ignored) has delay 0 and an http or https URL that isn't the page itself,
     resolved from every URL the page is served at and against every `<base href>` in it (`url=index.html` on
     `old/index.html` reloads the page from `/old/index.html`, so it is a page);
     `url=/about` with no delay is no refresh at all, and a delayed refresh shows the page, so both need noindex;
   - a canonical is optional, and one that is there must be on the `site-url` host like any other; titles and links
     (absolute links to the site's host included) are checked as usual.

   Wherever the delisted reader can't be sure (an HTML named reference it doesn't know, a robots.txt form only some
   crawlers accept), it fails the page rather than pass it.

   Delisted mode reads pages with its own reader; indexed and noindex modes read them exactly as before. axe needs no
   setting for any mode: with no sitemap it checks the built pages alone.

### ci-node

The PR title, gitleaks, the audit (all as in ci-site), actionlint (only with `lint-workflows`), then Go (only with
`go-version-file`), install, ESLint (with a config) and tests (with a test script). This repo's own `ci.yml` calls it by path, so its PRs run their own version of
it, and their titles are Conventional Commits too (Release Please reads them).

With `go-version-file` (a repo with Go in it, such as a Go desktop app wrapped by a package.json so turbo runs
`go build`, `go test`, `go vet`, gofmt and govulncheck through the repo's own scripts), the job sets up Go before the
install, so the install, ESLint and tests all have `go` on the PATH:

```yaml
    uses: CoderizeHQ/actions/.github/workflows/ci-node.yml@v1
    with:
      go-version-file: apps/desktop/go.mod
```

- **The input** is the go.mod's path from the repo root. It must be a relative path ending in `/go.mod` (or just
  `go.mod`), with no `..`, no leading `/` and no hidden folder, and the file must be there; anything else fails the job
  before setup-go reads it.
- **The version** comes from the go.mod's `go` and `toolchain` lines, through `actions/setup-go` (pinned to a commit).
- **The cache** is setup-go's own: the module and build caches, keyed on the `go.sum` beside the go.mod, and off when
  there is none. Nothing is skipped on a cache hit; the cache only saves downloads.
- **Empty** (the default), neither Go step runs, and the job and its check (`ci / ci-node`) are as before.

With `lint-workflows: true`, the job runs [actionlint](https://github.com/rhysd/actionlint) (the release binary,
checksum-verified) over every file in the repo's `.github/workflows`, so a workflow that isn't valid YAML, or that
actionlint rejects, fails `ci / ci-node`. shellcheck and pyflakes stay off: it checks the workflow files, not the
scripts in their `run:` blocks. This repo's own `ci.yml` turns it on: GitHub validates every reusable workflow a
ruleset workflow calls before any job starts, so on 2026-12-14 one unparseable file (#92, a plain-scalar `run:` with
`: ` in it) failed `site-checks` on every site PR for about 19 hours until #99. Off (the default), the step doesn't
run.

With `test-database: true` (an API whose tests need Postgres; STANDARDS.md 6), the job makes an empty database for
itself just before the tests and drops it after them, whatever happened (`scripts/testDatabase.mjs`):

- **Where:** on the runner VM, the `test-db` container (CoderizeHQ/runners): Postgres 18, as in production, on a RAM
  disk, on the jobs network with no published port, reachable from job containers only. The autoscaler gives every job
  `CODERIZEHQ_TEST_DB`. On a GitHub-hosted runner (the `RUNNER_LABEL` fallback, and this repo's own CI) the step
  starts the image's own PostgreSQL 18 (`ubuntu-26.04`), listening on localhost only. Any other runner fails the step
  with what's missing, so `ci / ci-node` can't pass without the database.
- **Who:** the role `ci`: `LOGIN CREATEDB`, not a superuser, and no password. pg_hba trusts `ci` from the jobs network
  (or 127.0.0.1) and refuses every other role over the network. There is no secret to pass or to leak; nothing about
  the database needs masking in the log.
- **Separation, not isolation:** each job's database is `ci_<unix seconds>_<12 random hex>`, so concurrent jobs never
  share one by accident. They share the server and the role, so a job's own code could, on purpose, open, change or
  drop another running job's database, or fill the VM server's 1 GB RAM disk. What it can reach is other runs' test
  fixtures and CI's availability, nothing else: no client data, no credential, nothing outside the VM. Running code
  there at all takes push access to a private CoderizeHQ repo.
- **Cleanup:** the drop step runs `if: always()` (`DROP DATABASE ... WITH (FORCE)`). Before making its own, every job
  drops, best effort, every database `ci` owns that is over three hours old by its name, dated ahead, or not named
  like ours (only jobs make databases there). The database is made inside this job, whose timeout is 60 minutes, so
  runner queue time never counts. The VM's server keeps its data on a RAM disk, so a restart empties it.
- **The tests** get one URL as both `DATABASE_URL` and `DIRECT_URL` (there is no pooler). The repo's test setup
  must migrate the empty database; ci-node doesn't. **Nothing but test fixtures ever goes in it:** never a dump, a
  restore or a copy of a real database.

This repo's own `ci.yml` turns `test-database` on. This repo is public and `RUNNER_LABEL` reaches only private repos,
so its PRs run on GitHub-hosted runners and exercise the fallback end to end:
`scripts/testDatabase.test.mjs` checks the database it was given is empty, writable, Postgres 18, and not a superuser's.

### deploy-preview

1. `build` (no credentials): `pnpm install --frozen-lockfile`, `pnpm run build`, the build uploaded as an artifact. The
   lockfile's SHA-256 is taken before anything from the site runs.
2. `deploy` (the preview role; one queue per site, a running deploy is never cancelled, the newest waiting one wins):
   - stores the build in `coderizehq-previews-798070830797` (a government site: `coderizehq-gov-builds-355600359887`,
     Government sites below) at `_builds/<site>/<commit>/files/<path>`, every write
     `If-None-Match: *` with its SHA-256 checksum; an existing complete build for the commit (its `manifest.json` is
     there) is reused, not an error;
   - writes `_builds/<site>/<commit>/manifest.json` last (the contract's format, with `workflow_sha` from the job's OIDC
     token), then checks every stored file against it;
   - if the commit is still main's head, copies the stored build into `sites/<site>/` server-side, keeping each file's
     Cache-Control (below), deletes what the build no longer has inside `sites/<site>/` only, behind the mass-delete
     guard (below);
   - invalidates `/sites/<site>/*` on the preview distribution only when something changed, and waits for it.
3. `notify` (only when `build` or `deploy` failed): emails ops@coderize.dev (see Notifications).

**Content-hashed files** (`isContentHashed` in `scripts/lib/files.mjs`) are the one rule behind both the cache headers
and the mass-delete guard, so the two can't disagree. A file is content-hashed when it is in `assets/` or `_astro/` at
the build root, is not a page, is an asset type (scripts, styles, fonts, images, wasm, and their source maps), and its
name ends:

- `-<hash>.<ext>` (Vite and Rolldown: `assets/index-BX12ab3d.js`, `assets/tow-B3FIx-3L.png`) or `.<hash>.<ext>` (Astro:
  `_astro/Foo.B3x9kq_Z.js`);
- or, for an image, `.<hash>_<shorthash>.<ext>`: Astro's optimised images (`_astro/icon.6reJa1b9_nw6iD.webp`), the
  source image's own hash, then the hash of the size, format and quality, so the name changes whenever the output can;

the hash being exactly 8 of `[A-Za-z0-9_-]`, with a capital, and not a capitalised word: what both bundlers write by
default. So `about-us.html`, `logo-dark.svg`, `assets/hero-1920x1080.jpg`, `assets/photo-summer2024.jpg`,
`assets/logo-version2.svg`, `assets/badge-v2final.png` and `assets/Newsletter-December.png` are not, and neither is an
Astro optimised remote image (`_astro/team-photo-2024_Z1abc.webp`: its name comes from the URL, whose content can
change). Nor are the few real hashes with no capital (`assets/browserAll-0hm0q9c3.js`) or that read as a word
(`Dfpkqkaa`): that errs towards a short cache and a stricter guard, never towards a stale one.

**Cache-Control** is set when deploy-preview stores the build, and every publish (preview and release) copies it as
stored: a year, immutable (`public, max-age=31536000, immutable`), for content-hashed files, which a new build only ever
replaces under a new name; 5 minutes (`public, max-age=300`) for everything else, which can change under the same name
at any deploy. Up to 1.15.1 the cache used a looser rule (any 8 or more of `[A-Za-z0-9_-]` after a `-` or `.`), which
also cached `assets/hero-1920x1080.jpg` and `assets/Newsletter-December.png` for a year: a returning visitor kept the old
one when it changed under the same name. An object a publish doesn't copy (its content unchanged) keeps the header it
was published with until it next changes.

**The mass-delete guard** (`deleteGuard` in `scripts/lib/build.mjs`; deploy-preview's publish and release's publish
both use it) stops a broken build from emptying a site. Content-hashed files are left out of its share: a bundler
update that re-chunks (vite 8.3.8 to 8.4.0 merged Sandy Streets' pixi chunks into new ones), or a change to image
settings that re-renders Astro's optimised images, drops them and writes new ones under new names, and nothing a
visitor loads by a fixed URL goes. With every other file counted, the publish is refused when more than 10 files would
be deleted in all (hashed or not) and:

- the counted files deleted are more than `max-delete-share` (25%) of the counted files there now, however few those
  are: a broken build of a small app that keeps only `index.html` is refused, and so is a wrong build folder, where
  every page goes (the refusal says none would be left);
- or there are no counted files there at all, so nothing to check the deletions against.

10 or fewer deletions in all always pass, as before, and hashed files the build no longer has are deleted as before.
The log says what it counted: `delete guard: 13 content-hashed files replaced (not counted), 1 of 10 unhashed files
deleted`, and a refusal names both numbers. If a large deletion is intended, raise `max-delete-share` in the site's
workflow for one run (`1` passes anything).

With `rebuild-commit` (a content rebuild, below), `build` first checks the run is the `content-rebuild` dispatch on main
and the input a 40-character SHA, then checks out and builds that commit instead of the run's; `deploy` stores it at
`_builds/<site>/<commit>/rebuilds/<run id>/` (the same write-once rules, its manifest naming the run and the content
hash), queued apart from push deploys (`deploy-preview-<site>-rebuild`), and leaves the preview alone. The OIDC token
still names the run's own commit, which the deploy role trusts as before.

### release

1. `verify` (no AWS), through GitHub's API:
   - a version tag `vX.Y.Z`: `release-check` (the release App's merged `release-please--` PR whose merge commit is the
     tagged commit, opened by the release App, release files only, James's approval at its final commit, and the
     GitHub release made by the release App). James's approval is his GitHub review at the head, or (B375) his Approve
     on the work ledger's Releases page, which shows as the release App's own merge of the PR: the App merges only in
     platform's release-approvals job, on the ledger's message, at the head he approved. A request for changes at the
     head still refuses it;
   - `refs/heads/main` (the weekly dependency run): `release-check/dependencyCheck.mjs`. Every commit since the last
     version release up to the run's commit must be the squash of a Renovate App PR from `renovate/**` with only
     Renovate's verified commits, changing only `pnpm-lock.yaml` (and for a pnpm update package.json's
     `packageManager` line, to a minor or patch pnpm, nothing else in package.json), every version move minor or patch
     from the npm registry, all checks passed. Renovate's weekly lock file maintenance is released by the same rule
     as merge-renovate's lock-file kind (W-4587, below; both read it from `scripts/lib/renovate.mjs`): exactly the
     title "chore(deps): lock file maintenance", from `renovate/lock-file-maintenance`, with Renovate's one-row table
     "lockFileMaintenance | All locks refreshed", and changing `pnpm-lock.yaml` alone. No range in package.json moved,
     so a version move of any size passes (this week's held 31 sites on transitive majors such as hookified 2.2.0 →
     3.3.1), though every package must still come from the npm registry. Its `renovate/stability-days` status is not
     required, since Renovate never clears it there and pnpm's `minimumReleaseAge` (24 hours by default) already keeps
     the rebuilt lockfile off younger versions. Its `ci / ci-site` and `axe / axe` must have run as GitHub Actions jobs
     and succeeded (skipped or neutral is not enough; the wrapper jobs `ci` and `axe` may skip), and every other check
     and commit status on its last commit must still pass; statuses GitHub can't show hold it. A PR whose title names
     lock file maintenance, or that comes from that branch, but misses any of those (another branch, an inexact title,
     no row, package.json or any other file changed) is held outright, never judged as an ordinary Renovate PR. The one other commit allowed is platform's file sync: written by the
     platform App through GitHub's API (committer web-flow, signed), one parent, no renames, and touching only platform's
     synced files that change neither the build nor the release (`CODEOWNERS`, `renovate.json` and
     `.github/workflows/merge-renovate.yml`; platform's `tofu/sites.tf` `local.site_files`, which `PLATFORM_FILES` must
     stay in step with). `merge-renovate.yml` is the one workflow allowed (W-4570): it only merges Renovate's PRs, each
     still judged by the Renovate rules here, and changes neither what is built nor how it's built or released. A sync
     of any other workflow (`deploy-preview.yml`, `release.yml` or anything else under `.github/workflows/`) waits for
     James, because it changes how that commit is built or released.
     The run still publishes the build deploy-preview stored for the run's own commit, never a rebuild. A gap with no
     dependency update (nothing new, or platform syncs alone) publishes nothing; anything else is left for James;
   - `refs/heads/main` from the `repository_dispatch` `go-live-release` (a go-live release): platform's apply sends it,
     as the platform App (`coderizehq-platform[bot]`, the only sender accepted), with `client_payload.site` naming the
     site, for a site going live by an alias move whose new distribution has no aliases yet. It publishes main's head,
     so the site's first publish needs no release PR and no `Release-As` commit. `publish` refuses it for a
     distribution that serves any name, and checks that again right before it writes, so it lands only where the
     new distribution's own `*.cloudfront.net` name serves it (public, but linked from nowhere), never on the site's
     domain. The domain gets it only through James's alias move (platform's `alias-move.yml`), which checks that
     build first; from then on the site's releases are version releases as usual. A dispatch
     from anyone else, or naming another site, is refused, never taken for a dependency run;
   - `refs/heads/main` from the `repository_dispatch` `content-rebuild` (a content rebuild, below), sent by the release
     App (`coderizehq-release[bot]`, the only sender accepted) with `client_payload.site` naming the site and
     `client_payload.content_sha256`: verify finds the commit live runs now itself (`scripts/lib/rebuild.mjs`), and
     publish takes that commit's rebuild stored by the same run, never the run's own commit (main's head). Refused
     like the go-live release when anything doesn't match, and never taken for a dependency run;
   - anything else is refused.
2. `publish` (the `release` environment, the live role; one queue per site):
   - finds the live distribution: the one whose Comment is exactly `<site>` (platform sets it), and the domain from
     its apex alias. The bucket is `coderizehq-live-<site>`. The site passes neither. A distribution with no aliases
     yet is a site moving in by an alias move (platform's `alias_move`, its docs/go-live.md "Zero-downtime cutover"):
     the old fleet still serves the domain, so the release publishes to the new distribution and runs the live checks
     below against its own `*.cloudfront.net` name, fetching the sitemap by its path there;
   - reads the manifest for the exact commit (waiting up to 20 minutes for deploy-preview to store it) and records a
     GitHub deployment to `live` whose payload names the commit, the release PR, the approver (or the Renovate PRs),
     the manifest's SHA-256 and the workflow commit;
   - downloads the stored files and checks each one's size and SHA-256 against the manifest: every file, except for a
     data refresh's version 2 manifest, where only the files live lacks (by MD5 against live's ETags) are downloaded;
   - copies each file with one CopyObject from `_builds/<site>/<commit>/files/` (the only writes the live role may
     make; never a multipart copy, which IAM refuses), deletes what the build doesn't have (same mass-delete guard),
     then checks the bucket holds exactly the build (sizes and MD5 ETags of the checked bytes). A government site
     deletes nothing and refuses a dropped page without a redirect (Government sites, below);
   - invalidates `/*` and waits, then checks the live home page and robots.txt are this build's bytes, robots.txt
     doesn't block every crawler and names a sitemap on the site's own host, and the sitemap answers. A site whose
     home page comes back with `X-Robots-Tag: noindex` is noindex on purpose (that header comes only from platform's
     `coderizehq-live-noindex` headers policy, which only a record with `"indexed": false` gets; a build can't set
     it): its robots.txt must instead disallow every crawler and name no sitemap, and no sitemap is fetched. A
     delisted site (platform's `delisted` exception; the site repo's `SITE_SEARCH` variable, which only platform's tofu
     sets, is exactly `delisted`) gets the same header but must stay crawlable: robots.txt may block no URL a built
     page is served at (read as ci-site's delisted mode reads it) and names no sitemap, every page the release
     publishes is fetched from live (at its own object key, the home page at `/`, never following an HTTP redirect,
     the first reads of `/` and robots.txt included: a page that answers a 3xx fails) and must answer 200 noindex (its
     own `X-Robots-Tag`, for every crawler or for Googlebot, so `otherbot: noindex` doesn't count, or robots meta),
     except redirect (meta refresh) and error pages as ci-site's delisted mode excepts them, and no sitemap is
     fetched;
   - marks the deployment successful, or failed with the reason.
3. `notify`: emails ops@coderize.dev when `publish` succeeded, or when `verify` or `publish` failed (a refusal
   included, with its reasons). Nothing is sent when there was nothing to publish, for a run on a ref release can
   never take (neither a version tag nor main), for a weekly dependency run held for James (platform's weekly digest
   lists it), or for a backup cron run repeating the week's run (Notifications).

### Government sites

A government site (platform's `"government": true` record, in the Government account 355600359887, built by platform's
`aws/government`) holds public records, which are never deleted, only archived. Platform writes `account: government`
into every call the site's workflows make to `deploy-preview.yml` and `release.yml` (its deploy, release, rebuild and
refresh workflows). Every other site passes nothing and gets `account: live`, which behaves exactly as before. The
value is `live` or `government`; anything else fails the job's first step, before any AWS call. The account map is
`ACCOUNTS` in `scripts/lib/build.mjs` (live 243891826043, government 355600359887); `release.yml`'s `Pick the account`
step repeats it, and a test keeps the two the same.

| | `account: live` (the default) | `account: government` |
| --- | --- | --- |
| deploy-preview stores the build in | `coderizehq-previews-798070830797` | `coderizehq-gov-builds-355600359887` (Object-Locked, governance, 7 years), same `_builds/<site>/<commit>/` layout, same write-once rules |
| deploy-preview's role | `coderizehq-preview-deploy-<site>` (798070830797) | the same role, which platform lets write and read its own `_builds/<site>/` in the government bucket |
| the preview | `https://<site>.preview.coderize.dev`, copied from the stored build | the same, copied across accounts from the government bucket |
| release's role | `arn:aws:iam::243891826043:role/coderizehq-live-publish-<site>` | `arn:aws:iam::355600359887:role/coderizehq-live-publish-<site>` |
| release copies from / into | the preview account's builds / `coderizehq-live-<site>` | the government builds / `coderizehq-live-<site>` in 355600359887 (Object-Locked) |
| what the build no longer has | deleted, refusing a drop of more than `max-delete-share` (25%) of the files without a content hash (the mass-delete guard, deploy-preview above) | **never deleted** (below); `max-delete-share` has nothing to guard |
| the deployment record's payload | as before | adds `"account": "government"` |

**Never delete.** A government release deletes nothing from live:

- a file the build no longer has (an old hashed bundle, an image, a document) stays in the live bucket, and its URL
  keeps answering;
- a page (an `.html` or `.htm` object) the build no longer has refuses the release, before anything is copied or
  written and with every such page listed, unless the site's redirect map has an entry for the page's URL (the router's
  URL for it, with no trailing slash: `/` for `index.html`, `/<dir>` for `<dir>/index.html`, `/<key>` for any other
  page). The router keys the map by the path as the browser sent it, so the key is matched raw, with each segment
  through `encodeURIComponent`, or as a browser encodes it (spaces and unicode encoded, `#` and `?` as `%23` and `%3F`,
  other reserved characters left alone); the refusal lists each page in that last form. A redirected page stays in the bucket too, and the router answers its URL with
  the 301 before the file is ever reached (it reads the redirect map before any file). To drop a page, add a redirect
  for it to the record's `redirects` (platform `sites/<site>.json`), apply, then release. The kept page is still in
  the bucket, so every later release checks its redirect again: taking the redirect out would serve the old page again,
  and is refused the same way;
- the check after the copy allows exactly the kept objects beside the build; the summary counts them.

The redirect map comes from where the router reads it: platform's redirect sync writes each government record's
`redirects` into the CloudFront KeyValueStore `coderizehq-government-redirects` (key `<apex><path>`). Release reads it
only when a page is dropped: `cloudfront:DescribeKeyValueStore` finds its ARN by name, then
`cloudfront-keyvaluestore:ListKeys`, 50 keys a call, keeping the keys whose apex, dots as hyphens, is the site name. So
a page can only be dropped once its redirect is really served, not merely written in a file. The KeyValueStore API is
signed with SigV4A, which `@aws-sdk/signature-v4a` (pure JS, imported by `scripts/lib/aws.mjs`) provides.

**Object Lock.** S3 refuses an upload to a bucket with a default retention unless it carries a checksum header. Every
PutObject here already names its SHA-256 (`x-amz-checksum-sha256`), and the S3 client pins the SDK's own default
(`requestChecksumCalculation: 'WHEN_SUPPORTED'`) so a runner's `AWS_REQUEST_CHECKSUM_CALCULATION=WHEN_REQUIRED` can't
turn it off. A copy into a government bucket also asks S3 for the copy's SHA-256 (`x-amz-checksum-algorithm: SHA256`);
a live site's copy request is unchanged. `scripts/government.test.mjs` checks both on the wire through the SDK, and the
in-memory store refuses an upload or copy into a locked bucket without one, and any delete there.

### Content rebuilds

For a live site whose build bakes in content from an API (event pages, testimonials, prices), so that the content
reaching live doesn't wait for a code release. Platform's record field `rebuild` opts a site in, and platform's content
check (its `release-bootstrap.yml`, as the release App) hashes the record's content URLs each hour; when the hash
changed it sends the site's repo the `repository_dispatch` `content-rebuild` with the site and the hash. The site's
platform-written rebuild workflow (`rebuild.yml`, or `rebuild-<site>.yml` in an app repo) runs three jobs in one run:

1. `rebuild-target.yml`: checks the dispatch and finds the **commit live runs now**, the newest successful deployment
   to `live` (or `live-<site>`), and only if it still passes the rules that let it go live: a version tag on it passes
   `release-check`, or it is a dependency-only release on top of the last version (`dependencyCheck.mjs`). Nothing
   live, a go-live release (before the first version release), or anything else is refused. So a content rebuild
   never ships code: merges not yet released stay unreleased, and a rolled-back site is rebuilt at the version it
   was rolled back to.
2. `deploy-preview.yml` with `rebuild-commit`: builds that commit with no credentials and stores it as this run's
   rebuild (above). The commit's first build is never touched.
3. `release.yml`: verify finds the target again on its own and must agree; publish copies this run's stored rebuild
   to the distribution that already serves the site, refuses one with no aliases yet (an alias move under way), and
   asks again right before it writes whether live still runs that commit (a release published meanwhile wins: the
   rebuild is refused, and platform's next check rebuilds the new commit if the content still differs). It records a
   deployment of kind `content` whose payload adds `rebuild` (`run`, `basis`, `tag`, `content_sha256`), shares the
   per-site release queue, keeps the mass-delete guard, runs every live check and emails ops@ like any release.

No new trust: every AWS call is made by the same roles as before (the preview role for `deploy-preview.yml` on main,
the live role for `release.yml` in the `release` environment on main), and both read and write only
`_builds/<site>/*` and the site's own bucket, as they always did.

### Data refreshes

For a live site whose build bakes in data from a feed that needs credentials and has to stay fresh by a rule
(lapeerrealty.com's MLS listings: Realcomp allows displayed data at most 12 hours old; James, C2614). Platform's record
field `refresh` (`{ "every": "3h", "secrets": ["REALCOMP_CLIENT_ID", "REALCOMP_CLIENT_SECRET"] }`) opts a site in,
gives its repo a `refresh` environment (`refresh-<site>` for a package site; main and version tags only, since a
release builds there too) whose secrets James types in,
and platform's refresh check (its `release-bootstrap.yml`, as the release App) sends the site's repo the
`repository_dispatch` `data-refresh` (`{ site, reason }`) every `every` hours and straight after a release publishes.
**The code is always the commit James approved in the site's last release; only the feed data changes.** The site's
platform-written refresh workflow (`refresh.yml`, or `refresh-<site>.yml` in an app repo) runs four jobs:

1. `rebuild-target.yml`: checks the dispatch and finds the commit live runs now, exactly as for a content rebuild,
   with one difference: a go-live release (an alias move under way) is taken too, but only when its commit is itself an
   approved release (`approvedCommit`: a version tag passing `release-check`, or a dependency-only gap). main's head
   that no release names never gets the secrets.
2. `refresh-build.yml`: the only job the secrets reach. It names the environment (an environment's secrets reach only a
   job that names it, and the calling job can't, so the caller passes them with `secrets: inherit`), checks the
   inputs (the environment matches the package, each name follows platform's rules again: none the runner or the
   build's tools read, none a framework inlines into pages), checks out the commit, hashes the lockfile, runs
   `pnpm install` with no secrets, then takes only the named secrets (a missing one fails here) into a file only the
   build step reads and deletes (never `$GITHUB_ENV`, so the upload never sees them), builds and uploads `site-build`.
   `build-dir` must be a relative folder inside the package, with no `..`. Anything `pnpm install` writes to the job's
   environment files is discarded and the build refused, so install scripts can't reach the steps that hold secrets.
   Outside a `data-refresh` dispatch, `commit` must be the run's own commit. It has Contents: read only: no `id-token`, so no AWS role can trust it.
3. `deploy-preview.yml` with `rebuild-commit` and `refresh-lockfile-sha256`: skips its own build, stores the run's
   `site-build` write-once at `_builds/<site>/<commit>/refreshes/<run>/` (its manifest says `refresh: { run }`), and
   leaves the preview alone. No secret reaches it. It uploads only what changed: its base is the newest complete
   stored refresh of the same commit (one delimiter list of `refreshes/`, newest run first, passing over any that stopped
   before its manifest), else the commit's own build, used only if that base was stored by the same actions commit (`workflow_sha`), since a stored object
   keeps the Content-Type and Cache-Control its storing run gave it. A file whose path, size and SHA-256 match the
   base's isn't uploaded; its entry in the manifest (`version: 2`) carries `key`, the object the base holds for it,
   always resolved (never a reference to a reference) and always the same path in a stored build of the same site and
   commit (`readManifest` refuses anything else, or any `..`). Every object the manifest names, reused ones included,
   is checked (size and SHA-256) before the manifest is written, so a failed check leaves no manifest for a later
   refresh to take as its base (another attempt's manifest, if it won the write, is checked too), and release reads, checks and copies each file
   from its `key`. Stored builds are never deleted, so a referenced object stays put. Version 1 manifests (no `key`)
   still read and publish as before, and they are still what gets written for everything that reuses nothing: a
   commit's own build, a content rebuild, and a refresh with no usable base are version 1 in exactly the old format,
   so a release on an older actions commit (a pinned `v1.x`, or `v1` moved back) reads them. Only a refresh that
   reuses an object is version 2 (`key` on any other manifest is refused). A version 2 manifest also gives every
   file's `md5` (its object's ETag, checked with the rest before the manifest is written), so release compares live's
   ETags (from the listing it already makes) with them and downloads only the files live lacks, checking each against
   the manifest before anything is written; every other manifest is downloaded in full, as before. Release publishes only its own run's
   refresh, so a version 2 manifest is read by the actions commit that wrote it; after `v1` moves back, refreshes
   store in full again as version 1.
4. `release.yml` with `refresh: true` and `refresh-results` (how build and store ended): verify finds the target again
   and refuses unless both succeeded (so a failed refresh is emailed, never silent); publish copies the run's stored
   refresh, also to a distribution with no names yet (the feed data goes in before an alias move's names move), and
   refuses if live moved meanwhile. It records a deployment of kind `refresh` whose payload adds `refresh` (`run`,
   `basis`, `tag`, `reason`).

**Releases with the data** (James, C2620 a). A release publishes the build stored for its commit, built with no
secrets, which over a refreshed site would delete the feed's pages (and be refused by the mass-delete guard). So a
refresh site's platform-written release workflow (and so `fleet rollback`, which starts it on an older tag) calls
`release.yml` with `check-only: true` first: verify alone, whose `refreshable` output says whether the run's commit may
be built with the secrets (a version or dependency-only release; a go-live release only when its commit is an approved
one). Then `refresh-build.yml` and `deploy-preview.yml` on the run's own commit, then `release.yml` again with
`refresh: true`, which publishes that refresh: one release, with the feed data, never a build without it. A commit that
isn't refreshable is published as before. `refresh` on a release records the usual kind (`version`, `dependency`,
`go-live`) with the `refresh` payload beside it.

Trust: the live role and notify role are unchanged. Storing a refresh from a release on a version tag needs the
preview role to trust `deploy-preview.yml` on the site repo's version tags as well as main: platform gives only a site
with `refresh` the separate `aws/trust/preview-deploy-refresh.json.tftpl` (every other site keeps the main-only
`preview-deploy.json.tftpl`); tags are made only by the release App. This is the cost of releasing with the data in
one run (C2620 a).


### Previews with the feed

A site whose platform record has `preview_feed` (James, 2026-12-18; platform README "Previews with the feed") shows its
feed's data on its preview too. Its platform-written deploy workflow calls `deploy-preview.yml` with `leave-preview: true`
(the commit is built with no secrets and stored for release as always, and the preview is left alone), then
`refresh-build.yml` on main's head in the `refresh` environment with `artifact-name: preview-feed-build`, then
`deploy-preview.yml` again with `preview-feed-lockfile-sha256`, which skips the build and publishes that artifact straight
into `sites/<site>/` with overwriting writes, storing none of it. Release copies only from `_builds/`, and the live
publish role reads only `_builds/<site>/`, so the feed's build is never released. Main only, live account only.
### Notifications

Email only (James's call, C955 a), to ops@coderize.dev, from `CoderizeHQ <notify@notify.coderize.dev>` through SES in
the live account with the `coderizehq-notify` configuration set (bounces and complaints go to platform's feedback
topic). The `notify` jobs run `scripts/notify.mjs` as `arn:aws:iam::243891826043:role/coderizehq-notify-send`, fixed in
the workflows. platform's `aws/live/notify.tf` makes that role: it trusts only `deploy-preview.yml` and `release.yml`
at `v1`/`v1.*`, from a site repo (by id, from the site records) on main or a version tag, and may only call
`ses:SendEmail` from that address to that one recipient. The email is plain text: the site, ref, commit, each job's
result, the live URL and approval for a release, a refusal's reasons, and the run's link.

Release's `notify` sends nothing in two cases (James, C2719 c), decided by `notify.mjs decide` before any AWS:

- **A hold.** The weekly dependency run (GitHub's cron, or platform's `weekly-dependency-release` dispatch as the
  release App) refused only because the gap is left for James: verify's `hold` output. A hold isn't an error, and one
  platform sync of `release.yml` holds every site at once (21 sites, about 50 emails on 2026-11-24). Platform's weekly
  digest lists every held site in one email instead (its `scripts/siteReleases.mjs`, release-bootstrap's
  `site-releases` and `release-digest` jobs), with the reasons, since when, and whether a release PR is open; it finds
  each hold by the line `release-hold: {"reasons":[…],"base":"vX.Y.Z"}` that verify prints (`HOLD_MARKER` in
  `scripts/release.mjs`). The run still fails in verify, with the reasons as errors and a "Held for James" summary, so
  main's release shows it isn't released and platform's dispatcher still counts it as the week's run. A hand-started
  run (`workflow_dispatch`) still emails its hold.
- **A repeat.** A run of the site's backup cron that comes after a run in the same slot (the cron's last Tuesday 09:37
  UTC, read from `github.event.schedule`) by the cron, a hand start or platform's dispatch as the release App, for the
  same commit, which ended the same way and whose own `Email ops@` step succeeded. A cron run for a newer commit, one
  that ends differently (a publish that fails this time), or one after a run that emailed nothing (a hold, then a
  real failure on the cron) emails.

Every other failure emails as before: a publish error, any refusal that isn't a hold, and a job that fails outright.
If the decide step can't read the runs, it emails.

### Merging Renovate's PRs

Fleet policy (W-3413). Renovate merges a site's minor and patch PRs itself (platform's `renovate/site.json`; its App
may bypass the `sites` ruleset's review for its own PRs, B145), but only on its next run. `merge-renovate.yml` merges
them as soon as their checks pass, as a dedicated merge App. A site repo calls it when `site-checks` finishes:

```yaml
on:
  workflow_run:
    workflows: [site-checks]
    types: [completed]
permissions: {}
jobs:
  merge:
    if: github.event.workflow_run.conclusion == 'success' && startsWith(github.event.workflow_run.head_branch, 'renovate/')
    uses: CoderizeHQ/actions/.github/workflows/merge-renovate.yml@v1
    permissions:
      contents: read
      actions: read
      pull-requests: read
      checks: read
      statuses: read
```

The caller passes no secrets (B487-1). The merge App's client ID and private key are the environment secrets
`MERGE_APP_CLIENT_ID` and `MERGE_APP_KEY` of the caller's `renovate-merge` environment, which only `main` may use
(platform makes it in each site repo). The workflow's `merge` job declares `environment: renovate-merge`, and a reusable
workflow's job-level environment reads the caller repository's environment secrets. A `workflow_run` run's ref is the
default branch, so the `main` rule lets it in, and a job on any other branch can't read the key.

A `workflow_run` run uses the caller's workflow from the default branch, never the PR's, and the job never checks out
the PR: it loads `scripts/mergeRenovate.mjs` from this repo at the workflow's own commit and decides from GitHub's API
alone, on the run's own read-only token. It merges only when all of these hold, and logs why not otherwise (a "no" is a
normal, green run):

- the PR is Renovate's App's (`coderizehq-renovate[bot]`, by login and user ID), from a `renovate/` branch in the same
  repository (no fork), into `main`, open and not a draft;
- it changes exactly `pnpm-lock.yaml`, and every commit on it is Renovate's own verified commit;
- its title and update table say minor or patch: "update [dependency] X to vA.B.C" or "update all non-major
  dependencies", every Change `a.b.c → x.y.z` strictly newer and within its major (and, for 0.x, its minor, as the
  weekly release reads it). A major, a downgrade, a range, a digest or a truncated body is left for Renovate and James;
- or it is Renovate's weekly lock file maintenance (James, 2026-12-28, W-3495): exactly the title "chore(deps): lock
  file maintenance", from `renovate/lock-file-maintenance`, with Renovate's one-row table "lockFileMaintenance | All
  locks refreshed". It still changes `pnpm-lock.yaml` alone, so every version stays inside package.json's ranges.
  The weekly dependency-only release reads it the same way, from the same `scripts/lib/renovate.mjs`, so a lock file
  maintenance PR this merges is released too (W-4587);
- on the PR's current head commit, `ci / ci-site`, `axe / axe` and any `extra-checks` succeeded as GitHub Actions
  check runs, the latest `renovate/stability-days` status is a success set by Renovate's App, and nothing else is
  failing or still running. A same-named status, a run from another App, or a check run named like Renovate's status
  counts for none of them. Lock file maintenance skips the stability status, which Renovate never clears there
  (platform's `app.json` turns it off for app repos for the same reason); pnpm's own `minimumReleaseAge` (24 hours by
  default) keeps the rebuilt lockfile off versions younger than that.

The `decide` job runs that decision outside the environment, so a "no" never enters it or creates a deployment. Only a
"yes" starts the `merge` job in the environment, which decides again on the run's token, with the same script commit and
inputs, so every gate still holds at the moment of the merge. Only then is the merge App's token minted (the caller's repository alone, `contents: write` and `pull-requests: write` only, the pair GitHub's REST merge
needs from an App token), and its one use is
the merge: a squash with the decided head SHA (`PUT …/pulls/<n>/merge` with `sha`), so a push after the decision makes
GitHub refuse it. A merge GitHub refuses (405, 409, 422) is a warning, and Renovate's next run merges the PR as before; a
401 or 403 means the token lacks a permission, and fails the run.

It is inert until James creates the merge App (client ID and private key, as the `MERGE_APP_CLIENT_ID` and
`MERGE_APP_KEY` secrets of each caller's `renovate-merge` environment; the App needs Contents and Pull requests read and
write) and platform adds it as a pull_request-mode bypass actor
on the `sites` ruleset, then writes the caller into the site files.

### Android builds and releases

The mobile games (sandystreets-app, railyardout-app, traintrackpuzzle-app) build and release in Actions, not on the
hub (STANDARDS.md 6, "Android apps"; the mobile plan's B3). A game's `android.yml` calls both:

```yaml
jobs:
  build:
    uses: CoderizeHQ/actions/.github/workflows/android-build.yml@v1
    with:
      emulator: ${{ github.ref_type == 'tag' }}
    permissions:
      contents: read
  release:
    if: github.ref_type == 'tag' || github.event_name == 'workflow_dispatch'
    needs: build
    uses: CoderizeHQ/actions/.github/workflows/android-release.yml@v1
    with:
      package-name: dev.coderize.sandystreets
    permissions:
      id-token: write
```

**`android-build`** runs on GitHub-hosted `ubuntu-26.04`, written literally, never `RUNNER_LABEL`: the image carries
the Android SDK with its licences accepted, and KVM. JDK 21 (Temurin) is set explicitly, since the image defaults to
25, with setup-java's Gradle cache (written from the default branch only). It builds the web app
(`pnpm install --frozen-lockfile`, `pnpm run <build-script>`), runs `pnpm exec cap sync android`, then
`sh ./gradlew :app:lintDebug :app:testDebugUnitTest :app:assembleDebug :app:bundleRelease` (lint on `:app` only, since
plugin modules under `node_modules` can fail it; `sh`, since the games commit `gradlew` without the executable bit).
The release bundle must come out unsigned. The debug APK and the AAB are uploaded as `android-debug-apk` and
`android-release-aab` for 14 days, and the job summary says how long Gradle took.

The version comes from `package.json` (release-please bumps it), passed to Gradle as `-PversionName` and
`-PversionCode`, which the game's `app/build.gradle` reads:

- `versionName` is the version, `X.Y.Z` with no pre-release;
- `versionCode` is `major × 1,000,000 + minor × 10,000 + patch × 100 + build-number`, so 0.6.0 is 60000 and 1.2.3 is
  1020300. Minor and patch go up to 99 and major to 2099, which keeps every code under Play's 2,100,000,000;
- a version tag must be `v` plus `package.json`'s version and builds with `build-number` 0. A branch test upload
  passes 1 to 99, so its code never repeats a release's.

With `emulator: true` (off by default; the games turn it on for tags and manual runs) a second job boots a
`google_apis` x86_64 emulator at `emulator-api-level` (`reactivecircus/android-emulator-runner`), installs the debug
APK, starts it from the launcher and waits 20 seconds. It fails on a crash, an ANR or an app that isn't running, and
keeps the screenshot and the logcat as `android-smoke`. An emulator can't check haptics, Play Games sign-in or cloud
save: those are the internal track's phone check.

**`android-release`** runs in the game repo's `play` environment, where James taps approve on each upload, and runs
none of the repo's code. Before any credentials it checks the run: a version tag push (`vX.Y.Z`) or a manual run on a
branch, never a pull request; a CoderizeHQ repo, whose name names the role; and the settings. Then:

1. It downloads the run's unsigned AAB and refuses one that is already signed.
2. It assumes `coderizehq-play-upload-<repo>` (fifteen minutes). The credentials are that step's outputs only, so they
   reach the next step alone.
3. That step reads `/coderizehq/play/<repo>/upload-keystore` (base64 PKCS12) and `upload-password` from SSM into a
   tmpfs under `RUNNER_TEMP`, masking both.
4. jarsigner signs with the keystore's one private key (SHA256withRSA), with the password read from its file, never
   from argv or the environment. `jarsigner -verify` must pass, and the signer's SHA-256 (`keytool -printcert`) must
   equal the repo variable `PLAY_UPLOAD_CERT_SHA256` (64 hex digits, colons allowed). A mismatch fails the run, and
   nothing is uploaded.
5. An `always()` step deletes the key and unmounts the tmpfs, before anything talks to Google.
6. `google-github-actions/auth` signs in by Workload Identity Federation as the Play service account (no JSON key),
   from `workload-identity-provider` and `service-account` or the variables `PLAY_WIF_PROVIDER` and
   `PLAY_SERVICE_ACCOUNT`.
7. `r0adkll/upload-google-play` uploads to the **internal** track, `status: completed`, so testers get it at once.
   The track is fixed in the workflow, with no input. The service account can release to testing tracks only, so
   promoting to production stays James's own click in the Play Console.

A game needs, before its first release: the `play` environment with James as required reviewer, allowing version tags
and the branches he runs by hand; the `PLAY_UPLOAD_CERT_SHA256` variable; its role in platform's
`aws/live/play-upload/games.json`; and the Google side (the WIF pool and provider, the service account and its Play
Console invite).

### Release downloads

An app that ships files for people to download with each release keeps them in its own media store (platform's
`docs/apps.md`, "Release downloads"): LocalDocCheck's Windows MSI, its x64 and arm64 portable zips and
`SHA256SUMS.txt` at `downloads.localdoccheck.com`. Platform writes the app's `downloads.yml` for a record with
`aws.media.downloads`, calling this on each version tag:

```yaml
on:
  push:
    tags: ['v*']
jobs:
  downloads:
    uses: CoderizeHQ/actions/.github/workflows/publish-downloads.yml@v1
    with:
      app: localdoccheck-api
      working-directory: apps/desktop
      go-version-file: apps/desktop/go.mod
      apt-packages: msitools zip
      scripts: scripts/build.mjs scripts/package.mjs
      version-env: LOCALDOCCHECK_VERSION
    permissions:
      contents: read
      id-token: write
```

Both jobs run only from a `vX.Y.Z` tag (a push, or a manual run on the tag; never a pull request), on GitHub-hosted
`ubuntu-26.04` written literally, never `RUNNER_LABEL`: a release is built on a fresh VM, never on a runner a PR's job
used, and the image has sudo for apt and the AWS CLI.

**`build`** runs the repo's code with no credentials: `contents: read`, no `id-token`, no secrets, no environment.
It checks the inputs before the checkout (no `..`, no absolute paths, Ubuntu package names, `.mjs`/`.js` scripts, a
`version-env` ending in `_VERSION`), then sets up Go from `go-version-file` (no cache), installs `apt-packages` from
Ubuntu's archive (`msitools` carries `wixl`, which builds LocalDocCheck's MSI on Linux) and Node 26, and runs each of
`scripts` with `node` from `working-directory`, with the version (the tag without its `v`) in `version-env`. It
then takes exactly the files `<dist-directory>/SHA256SUMS.txt` names (`<sha256>  <name>`, plain names, never a link),
checks each against its sum, and uploads them with `SHA256SUMS.txt` as the artifact `release-downloads` (7 days). The
job summary lists each file's size and sum.

**`upload`** runs none of the repo's code: no checkout, no Node, only that artifact. In the app repo's `release`
environment, one release at a time:

1. Before any credentials it checks the run again, the app name, and that the build published this tag's version.
2. It downloads `release-downloads` and checks it holds exactly `SHA256SUMS.txt` and the files it names, plain files,
   each matching its sum (`sha256sum --check --strict`).
3. It assumes `arn:aws:iam::243891826043:role/coderizehq-app-downloads-<app>` (30 minutes). The credentials are that
   step's outputs only, so they reach the upload step alone.
4. Every file goes to `releases/<version>/` with `Cache-Control: public, max-age=31536000, immutable`, then to
   `latest/` with `public, max-age=300`, `SHA256SUMS.txt` last in each, so `latest/`'s sums never name a file that
   isn't there yet. Content types come from the extension (`.msi` `application/x-msi`, `.zip` `application/zip`,
   `.txt` `text/plain; charset=utf-8`, else `application/octet-stream`).
5. It finds the distribution whose comment is `coderizehq-app-<app>-media` (exactly one, or it fails), invalidates
   `/latest/*` and waits for it.

The role (platform `aws/live/app-downloads.tf`) trusts only this file at `v1` or `v1.*`, in the app repo's `release`
environment, from a `v*` tag, by repo id, and may only put files under `latest/` and `releases/` of the app's media
bucket and find and clear its own distribution: no read, list, delete or tags. A re-run overwrites the same keys; the
bucket keeps the old copies as noncurrent versions for 90 days.

## Versions: releases, the canary and `v1`

Each merge to main is released by Release Please (`release-please-config.json`, `.release-please-manifest.json`),
which platform's `release-bootstrap` workflow runs for this repo as the release App: it keeps a `chore(main): release
1.x.y` PR open, and once James merges it, tags `v1.x.y` and makes the GitHub release. So PR titles here are
Conventional Commits (`feat:`, `fix:`; `feat!:` would be v2): the squash commit is what Release Please reads.

`v1` (what every site calls) moves only through `release-bootstrap`'s `tag-actions` job, and only to the newest
`v1.x.y` release after the canary passed for it:

1. A platform PR names the release in `release/canary.json`. Applying it rewrites `deploy-preview.yml` in each canary
   site (records with `"group": "canary"`) to call `deploy-preview.yml@v1.x.y`, and that commit runs it: a fresh build,
   stored and published to the site's preview by the candidate. The roles trust `@refs/tags/v1.*`, so nothing else
   changes.
2. `release-bootstrap`'s `canary` job (every 15 minutes) reads each canary site's deploy-preview runs that used the
   release's commit and sets the commit status `canary` on that commit here, as the release App: `success` when every
   canary site's latest such run passed, `failure` when any failed, `pending` until each has one.
3. `tag-actions` (James starts it) moves `v1` to the newest release's commit only if that release passes `release-check`
   (the code at the current `v1`), and its latest `canary` status from the release App is `success`. A failure, or
   no result yet, leaves `v1` where it is.

Moving `v1` back is `release-bootstrap`'s `rollback-actions` job: `v1` goes to the release before the one it points
at, and that release's `canary` status is set to `failure` (rolled back) so `tag-actions` won't move forward to it
again; the fix ships as a newer release. Moving `v1` redeploys nothing: platform's `docs/release-safety.md` has the
urgent-fix steps and the refusal drills.

### ci-tofu

`check`: the PR title, `tofu fmt -check`, `tofu validate` per root, `node --test` (platform's trust-policy and other
unit tests), gitleaks over the full history. `trust`: the live negative trust tests (`scripts/trustProbe.mjs`). The
job's own OIDC token (platform, a pull request, `ci-tofu.yml@refs/tags/v1`) calls `sts:AssumeRoleWithWebIdentity` on
every role it must never reach, and each must answer AccessDenied:

| Role | Refused because the token has |
| --- | --- |
| `coderizehq-preview-deploy-<site>`, every site | another repository (platform, not the site's), another workflow file (not `deploy-preview.yml`), a pull-request ref (not main) |
| `coderizehq-live-publish-<site>`, every live site (not a preview-only record, `"live": false`, which has none) | another repository, another workflow file (not `release.yml`), no `release` environment, a pull-request ref (not a version tag or main) |
| `coderizehq-infra-deploy`, each account | the right repository, but another workflow file (actions' `ci-tofu.yml`, not platform's `apply.yml`), no `apply` environment, not main |

Every attempt differs from its role's trust in more than one way, so this proves the deployed policies refuse a
platform PR; platform's `aws/trust/trust.test.mjs` proves each condition on its own against the templates (another
repository, a fork, another workflow file, a branch instead of a tag, a `v10` tag, the live role without the release
environment). An assumed role fails the job (its credentials are never read), and so does any other answer than
AccessDenied, or a control that fails: the same token must assume `coderizehq-infra-plan` in each account through the
same unsigned call. Each refused role is checked to exist (`iam:GetRole` as the plan role), since STS refuses a role
that isn't there too. A site role that isn't made yet (a record merged before the apply that makes its roles) is a
warning, shown as "not made yet": nobody can assume a role that doesn't exist, and failing on it blocked every platform
PR until that apply ran. A missing `coderizehq-infra-deploy`, or every role of one kind missing in its account (what a
wrong role name here would look like), still fails; so the first role of a kind in an account, from a record not yet
applied, still blocks until its apply, which is the price of that guard. Only IAM's NoSuchEntity counts as missing:
any other `GetRole` error fails the job.

`plan`: per root, as the live account's `coderizehq-infra-plan` for the state (profile
`state`) and the root's own account's for its resources (profile `account`), `tofu plan -lock=false`. A root whose
provider needs a token the caller didn't pass (Cloudflare, GitHub) is skipped and says so. A root whose directory isn't
in the checked-out commit is skipped by `tofu validate` and by `plan` ("not in this commit"), with nothing else run
for it: so `aws/live-dns` (platform W-4390), `aws/live-mail` (platform W-4405) and `aws/live-apps` (platform W-4449)
are in the default list before platform's main has them, and a PR without them plans as before. `comment`: one PR
comment with every plan, updated on each push.

A root's `"parallelism"` sets how many resources its plan refreshes at once (`-parallelism`; OpenTofu's default of 10
without it). A value that isn't a JSON whole number from 1 to 50 (`0`, `"30"`, `false`) fails that root's plan
rather than quietly running at 10. aws/live's is 30, as in its plan in platform's `apply.yml` (platform #375): its refresh reads
about 1,540 resources and is mostly waiting, and its PR plan took 3m10s to 4m36s at 10. A plan only reads, so 30 is
safe on the plan role's read APIs: S3 and IAM don't throttle at it, and the provider's retries absorb CloudFront's and
CloudWatch's bursts. aws/live-apps (platform W-4449) is 30 for the same reason: it has about 460 resources. The other
roots keep 10. The key is in the matrix, so aws/live's check is named `ci / plan (aws/live, 243891826043, 30)`; no
ruleset requires a plan check by name (platform's requires the workflow).

### axe

Builds the site, serves the build the way live does (`/page` from `/page/index.html`, a missing page answers
`/404.html` with 404), and runs axe (Playwright and `@axe-core/playwright`, pinned in `pnpm-lock.yaml`) on its pages
in light and dark color schemes after the network is idle, against WCAG 2.2 AA with `target-size` enabled. It fails
on any violation, a page that doesn't answer 200, fewer pages than `min-pages`, or a sitemap URL with no built page.

Pages built from one template give the same violations, so a big family of them is sampled
(`scripts/axeScan.mjs`, `templateKeys` and `samplePages`). The family comes from the shape of the paths: a path
segment after the first is a slug when more than 10 different values (or `pages-per-template`, if higher) sit at
that place under the same parent. So 300 `/events/<slug>` pages are one family, `/events/*`; with more than 10
chapters, `/chapters/<c>/events/<slug>` is one family across every chapter, and `/chapters/<c>/contact` another. A
top-level page (`/about`) and a handful of siblings (`/legal/privacy`, `/legal/terms`) are never a family: each is
scanned. From a family of more than `pages-per-template` pages (3 by default), that many are scanned, sorted and
spread evenly from the first to the last, so every run scans the same pages; `0` scans every page. `min-pages` and
the sitemap check still count every built page, since they read the build's files, not the browser. The job summary
says how many pages were built and how many scanned, with a row per sampled family.

## Other pieces

| Path | What |
| --- | --- |
| `release-check/` | The `release` check as a composite action (`uses: CoderizeHQ/actions/release-check@v1`), and the code release.yml verifies with |
| `.github/workflows/ci.yml` | This repo's own PR checks: `ci-node` by path, with `lint-workflows` on. Its tests are every `*.test.mjs`, including dry runs of deploy-preview and release against an in-memory S3 (`scripts/lib/memoryStore.mjs`) |
| `config/gitleaks.toml` | The secret-scan rules every check runs gitleaks with |
| `.github/actionlint.yaml` | Tells actionlint 1.7.12, which doesn't know it yet, that `ubuntu-26.04` is a runner label (the Android workflows and `publish-downloads` name it literally) |

`v1` is moved only by `platform`'s `release-bootstrap` workflow (James starts it), as the release App, after the canary
(see Versions); the `tags` ruleset refuses everyone else.

## Not done yet

- The Android workflows haven't run on a game yet: each game's `android.yml` (the mobile plan's B4) is their first
  real run. The build minutes on hosted runners (estimated 6 to 10 a build) are measured there, from the build job's
  summary, and so is the WIF sign-in to the Play Developer API, which Google doesn't document for that API; the
  fallback is a JSON key in the `play` environment. Until then `scripts/androidWorkflows.test.mjs` checks their shape
  and runs their version, run-check and signing scripts against stand-ins for keytool and jarsigner.
- The canary covers `deploy-preview` only; `release.yml`, `ci-site` and `axe` on the canary channel come later
  (platform's `docs/release-safety.md`). So release's `account` input and never delete (Government sites) are proved by
  the tests, not by a canary run.
- ci-tofu's trust probe (`scripts/trustProbe.mjs`) tries live publish roles in the live account only, so a government
  site's `coderizehq-live-publish-<site>` in 355600359887 isn't probed yet (platform's `aws/trust` tests its policy);
  probing it needs `coderizehq-infra-plan` in that account and the trust job given its credentials.
- ci-tofu's plans of roots that use the Cloudflare provider need platform's `CLOUDFLARE_READ_TOKEN` secret (platform's
  README says what it is); without it those plans are skipped. The `tofu` root (GitHub settings) is planned against its
  last applied state with the run's own token, since the read App's key lives only in platform's main-only
  environments; a PR that imports a resource not yet in its state has that plan skipped, and apply.yml's plan on main
  shows it.
- ci-site's workflow standards check (each repo's files against the template) comes with the template in Phase 4.
- `publish-downloads` has no caller yet: platform writes `downloads.yml` only after it is in a `v1` release, since a
  repo file calling a workflow `v1` doesn't have fails on every tag. Its first real run is LocalDocCheck's next tag;
  `scripts/publishDownloads.test.mjs` runs its scripts with stand-ins for `node` and `aws` until then.
- ci-node's Go steps (`go-version-file`) don't run in this repo's own CI, which has no Go: `scripts/ciNode.test.mjs`
  checks their shape, their gate and the input check, and the first Go repo's PR is their first real run.
- The runner VM (Phase 3): jobs need `gh`, `jq`, `curl`, `unzip` and, for axe, Playwright's system packages
  (`playwright install --with-deps`, which needs root) on its image; ci-tofu's `trust` job also needs the AWS CLI.

## Fleet advisory sweep

Run `node scripts/advisorySweep.mjs` to audit non-archived CoderizeHQ repositories with a
pnpm lockfile. The sweep applies the CI gate's ignores, checks the workspace release age
and verifies eligible in-major overrides in temporary clones. By default it dry-runs.
Repeat `--repo <name>` to restrict the scan. Use `--json <file>` to save decisions and
errors. With `--write` it pushes verified overrides and opens one PR per affected repo.
It never merges PRs.

Add `--cards` to file one Build backlog card in the work ledger per flagged advisory that
has no in-major fix. It needs `WORK_LEDGER_URL` and `WORK_LEDGER_TOKEN`, and it creates
cards only together with `--write`; otherwise each flagged advisory shows as `card: dry-run`.

Use `--audit-failures` to scan only repos where an open PR's latest CI failed the
`Dependency audit` step. This includes Renovate PRs and skips drafts, forks, archived
repos and the sweep’s own branches. Repeat `--repo` to narrow the result further.
Run `--update-branches` as a separate pass.

### Updating the PRs an override unblocks

`node scripts/advisorySweep.mjs --update-branches` runs a separate pass instead of the scan. Once an override PR
has merged, the open PRs in that repo stay red: re-running their checks reuses the old merge ref, so the audit
still sees the vulnerable lockfile. Only a new merge commit with the base clears it.

- **Override PRs** are each repo's merged PRs since its last clean `--write` pass, or from the last 7 days when it
  has no record. Those records are kept per repo under `updatePasses` in the `--state <file>` JSON, so a `--repo`
  pass moves only its own repos on. An override PR is coderizehq-bot's from a `fix/advisories-` branch, fixing the
  ids its body lists as `- GHSA-… (severity)`. A hand-made PR counts too when its title names a GHSA id and it
  changed only `pnpm-workspace.yaml` and `pnpm-lock.yaml`; it fixes only the title's ids. One GraphQL search finds
  them across the org.
- **An open PR is picked** only when its latest CI run failed a `Dependency audit` step and that step's
  failing-advisory lines name one of the fixed ids. The latest CI run is the newest `pull_request` run for that PR
  on its current head of a workflow that calls ci-node or ci-site (the run's `referenced_workflows`), by when its
  latest attempt started; other workflows, and older CI runs of any workflow, don't count, and a run still going
  skips the PR. A failing-advisory line is auditCheck.mjs's `##[error]<module> <versions>: GHSA-… [<severity>] …`:
  its notices of ignored or unused ids, and its other errors (an expired ignore naming an id), don't count. The
  step's lines run from its `Run …auditCheck.mjs` header in the job log to the next step. When they can't be
  found for sure, the PR is skipped. A PR whose audit failed only on other ids, or that failed elsewhere, is
  skipped, as is a draft, a fork's PR, a `renovate/` branch (Renovate rebases those itself) and a head already up
  to date with its base.
- **Dry run by default:** it lists `would-update` PRs. With `--write` it updates each one in turn through the
  update-branch API, the merge that `gh pr update-branch` makes, held to the head it judged
  (`expected_head_sha`). A conflict or refusal is reported for that PR and the pass goes on.
- Each PR is reported as `updated`, `would-update`, `skipped (<reason>)` or `failed (<error>)`, on stdout, in the job
  summary and under `updateBranches` in the `--json` report. `--repo` limits the pass to those repos.
- Calls run one at a time. The pass stops when the REST or GraphQL budget falls under 1,000, or on a rate limit,
  and does not record the pass, so the next one looks back as far again. An update whose answer took the budget
  under 1,000 is still reported as `updated` before the pass stops. A repo with an error or a failed update
  keeps its old record too.

It never merges, never enables auto-merge and never pushes to a PR's branch.
