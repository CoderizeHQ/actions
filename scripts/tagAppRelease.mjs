// tag-app-release's step (platform docs/apps.md, "Releases"), for an app that runs on x86-64 (Unraid) and pulls its
// release from ECR instead of being deployed to the app server. Runs as the app's coderizehq-app-release-<app> role,
// which may only read and tag images in the app's own ECR repository:
// 1. checks the run is a version tag (vX.Y.Z), the release PR James approved;
// 2. waits, as deploy-app does, up to 15 minutes for build-app-image's <commit>-amd64 image of the tagged commit;
// 3. tags that image vX.Y.Z-amd64. Tags are immutable: a release tag already there is kept, so a re-run keeps the
//    first.
// Nothing is deployed and nothing is built here.

import { checkApp, checkCommit, imageTag, repositoryName } from './appImage.mjs'
import { imageBuildLookup, waitForImage } from './deployApp.mjs'
import { runIfMain, summary } from './lib/report.mjs'

/** A release tag as Release Please makes it: vX.Y.Z, no leading zeros, no pre-release. */
export function checkReleaseTag(tag) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? '')) throw new Error(`${tag || 'the ref'} isn't a release tag (vX.Y.Z)`)
  return tag
}

/** The ECR tag a release gives its amd64 image: vX.Y.Z-amd64. */
export const releaseImageTag = (version) => `${checkReleaseTag(version)}-amd64`

export async function tagAppRelease({
  aws,
  app,
  commit,
  version,
  imageBuild,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  imagePollMs = 20_000,
  maxImageChecks = 45,
  noRunChecks = 6,
  log = console.log,
}) {
  checkApp(app)
  checkCommit(commit)
  const tag = releaseImageTag(version)
  const repository = repositoryName(app)
  const from = imageTag(commit, 'amd64')

  await waitForImage({ aws, repository, commit, tag: from, imageBuild, wait, pollMs: imagePollMs, maxChecks: maxImageChecks, noRunChecks, log })

  if (await aws.addTag(repository, from, tag)) {
    log(`tagged ${from} ${tag}`)
    return { tag, tagged: true }
  }
  // Already there: a re-run, which keeps the first tag. Say so loudly if it names a different image.
  const [had, wanted] = await Promise.all([aws.digest(repository, tag), aws.digest(repository, from)])
  if (had !== wanted) log(`::warning::${tag} was already in ECR on ${had}, not ${from} (${wanted}); kept it, since tags are immutable`)
  else log(`${tag} was already tagged on ${from}; kept it`)
  return { tag, tagged: false }
}

runIfMain(import.meta.url, async () => {
  const { awsReleaseTag } = await import('./lib/aws.mjs')
  const { APP: app, COMMIT: commit, REF_TYPE: refType, VERSION: version, GH_TOKEN: token, REPO: repo } = process.env
  if (refType !== 'tag') throw new Error(`tag-app-release runs from a version tag, not a ${refType || 'run without a ref'}`)
  const { tag, tagged } = await tagAppRelease({ aws: awsReleaseTag(), app, commit, version, imageBuild: imageBuildLookup(token, repo) })
  summary(`${tagged ? 'Tagged' : 'Kept'} \`${repositoryName(app)}:${tag}\` (\`${imageTag(commit, 'amd64')}\`)`)
})
