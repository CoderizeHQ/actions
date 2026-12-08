// build-app-image's helpers (platform docs/apps.md, "Images"). The image is assembled without Docker (STANDARDS.md 6:
// jobs get no Docker): the app's production files, installed for Linux ARM64 by pnpm, go in as one layer on a pinned
// Node base image for ARM64, by crane in the build job, which has no credentials. Nothing ARM runs on the x86 runner.
// With linux/amd64 in `platforms` (an app that also runs on x86-64, such as Unraid), the same layer, which then holds
// the x64 packages too, goes on the same base image's amd64 variant, and is pushed as <sha>-amd64.
//
//   node appImage.mjs check   checks the app name, the platforms and that the repo installs the packages they need
//                             (build job); outputs `arches` (arm64, or arm64 amd64) and `amd64` (true or false)
//   node appImage.mjs push    pushes the built images to the app's ECR repository through ECR's API, tagged with the
//                             commit, and the amd64 one with <commit>-amd64 (push job, as coderizehq-app-build-<app>;
//                             crane never runs there)

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { output, runIfMain, summary } from './lib/report.mjs'

export const REGISTRY = '243891826043.dkr.ecr.us-east-1.amazonaws.com'
export const repositoryName = (app) => `coderizehq-app-${app}`

/** The app's name as platform's apps/<app>.json has it: it goes into role names and the ECR repository. */
export function checkApp(app) {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(app ?? '')) throw new Error('app must start with a-z and be at most 30 of a-z, 0-9 and -')
  return app
}

/** A full commit sha, the image's tag. */
export function checkCommit(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('commit must be a 40-character sha')
  return commit
}

/** A commit's image tag for one architecture: the commit for arm64 (the image the app server deploys), <commit>-amd64. */
export function imageTag(commit, arch = 'arm64') {
  checkCommit(commit)
  if (arch === 'arm64') return commit
  if (arch === 'amd64') return `${commit}-amd64`
  throw new Error(`no image tag for architecture ${arch}`)
}

const PLATFORMS = { 'linux/arm64': 'arm64', 'linux/amd64': 'amd64' }

/**
 * build-app-image's `platforms` input: comma-separated, always with linux/arm64 (the <sha> image the app server
 * deploys), plus linux/amd64 for an app that also runs on x86-64. Returns the architectures in build order.
 * @param {string | undefined} platforms
 * @returns {('arm64' | 'amd64')[]}
 */
export function parsePlatforms(platforms) {
  const items = (platforms ?? '').split(',').map((p) => p.trim())
  for (const p of items) {
    if (!Object.hasOwn(PLATFORMS, p)) throw new Error(`platforms: '${p}' isn't linux/arm64 or linux/amd64`)
  }
  if (new Set(items).size !== items.length) throw new Error('platforms: name each platform once')
  if (!items.includes('linux/arm64')) throw new Error('platforms must include linux/arm64, the image the app server deploys')
  return ['arm64', 'amd64'].filter((a) => items.includes(`linux/${a}`))
}

/**
 * The repo's pnpm-workspace.yaml must install Linux ARM64 (glibc) packages beside the runner's own, so packages with
 * native parts come as their ARM builds, and must inject workspace packages so `pnpm deploy` can copy the app out.
 * For an amd64 image as well, it must install x64 packages too: `x64`, or `current` when the runner is x64 (the pinned
 * crane already needs an x86-64 runner). A plain-text check of the settings, enough for the shape they're written in
 * (docs/apps.md).
 * @param {string} yaml
 * @param {{ arches?: string[], runnerCpu?: string }} [opts] the architectures built, and the runner's process.arch
 * @returns {string[]} problems
 */
export function checkWorkspace(yaml, { arches = ['arm64'], runnerCpu = process.arch } = {}) {
  const problems = []
  const block = yaml.match(/^supportedArchitectures:\s*\n((?:[ \t]+.*\n?)+)/m)?.[1] ?? ''
  const list = (key) => block.match(new RegExp(`^\\s+${key}:\\s*\\[([^\\]]*)\\]`, 'm'))?.[1].split(',').map((s) => s.trim()) ?? []
  const cpu = list('cpu')
  if (!list('os').includes('linux')) problems.push('supportedArchitectures.os must include linux')
  if (!cpu.includes('arm64')) problems.push('supportedArchitectures.cpu must include arm64')
  if (arches.includes('amd64') && !cpu.includes('x64') && !(cpu.includes('current') && runnerCpu === 'x64')) {
    problems.push('supportedArchitectures.cpu must include x64 (or current, on an x64 runner) for a linux/amd64 image')
  }
  if (!list('libc').includes('glibc')) problems.push('supportedArchitectures.libc must include glibc')
  if (!/^injectWorkspacePackages:\s*true\s*$/m.test(yaml)) problems.push('injectWorkspacePackages must be true')
  return problems
}

/**
 * The files in a tar archive (plain ustar, as crane writes an image tarball), by name.
 * @param {Buffer} buf
 * @returns {Map<string, Buffer>}
 */
export function readTar(buf) {
  const files = new Map()
  let off = 0
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512)
    if (header.every((b) => b === 0)) break
    const field = (from, len) => header.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '').trim()
    const prefix = field(345, 155)
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)
    const size = parseInt(field(124, 12) || '0', 8)
    const type = field(156, 1)
    if (type === 'L' || type === 'x' || type === 'g') throw new Error(`${name}: long names and extended headers aren't expected in an image tarball`)
    off += 512
    if (type === '' || type === '0') files.set(name, buf.subarray(off, off + size))
    off += Math.ceil(size / 512) * 512
  }
  return files
}

const sha256 = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`

/**
 * The registry manifest and blobs for the image in a crane/docker image tarball (manifest.json, its config file and
 * its gzipped layers). Digests are computed from the bytes, never taken from the file names.
 */
export function imageFromTar(buf) {
  const files = readTar(buf)
  const index = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? 'null')
  if (!Array.isArray(index) || index.length !== 1) throw new Error('the image tarball must hold exactly one image')
  const [{ Config, Layers }] = index
  const blob = (name) => {
    const b = files.get(name)
    if (!b) throw new Error(`the image tarball is missing ${name}`)
    return { bytes: b, digest: sha256(b), size: b.length }
  }
  const config = blob(Config)
  const layers = Layers.map(blob)
  const { os, architecture } = JSON.parse(config.bytes.toString('utf8'))
  for (const l of layers) {
    if (l.bytes[0] !== 0x1f || l.bytes[1] !== 0x8b) throw new Error('every layer in the image tarball must be gzipped')
  }
  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { mediaType: 'application/vnd.docker.container.image.v1+json', size: config.size, digest: config.digest },
    layers: layers.map((l) => ({ mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', size: l.size, digest: l.digest })),
  }
  return { manifest, blobs: [config, ...layers], os, architecture }
}

/**
 * Pushes the image in image.tar to the app's ECR repository through ECR's own API (no registry client, so no
 * third-party program runs where the push role's credentials are), tagged with the commit (arm64) or <commit>-amd64.
 * The image's own config must say linux on that architecture, so neither image goes out under the other's tag. A tag
 * that is already there is kept: tags are immutable, so a re-run of the same commit keeps the image it pushed first.
 */
export async function pushImage({ ecr, app, commit, arch = 'arm64', imageTar, read = readFile, log = console.log }) {
  const repository = repositoryName(app)
  const tag = imageTag(commit, arch)
  const ref = `${REGISTRY}/${repository}:${tag}`
  if (await ecr.hasTag(repository, tag)) {
    log(`${ref} is already in ECR; keeping it`)
    return { ref, pushed: false }
  }
  const { manifest, blobs, os, architecture } = imageFromTar(await read(imageTar))
  if (os !== 'linux' || architecture !== arch) throw new Error(`the image for ${tag} is ${os}/${architecture}, not linux/${arch}`)
  for (const b of blobs) {
    if (await ecr.hasBlob(repository, b.digest)) continue
    await ecr.uploadBlob(repository, b.digest, b.bytes)
    log(`uploaded ${b.digest} (${b.size} bytes)`)
  }
  await ecr.putManifest(repository, tag, JSON.stringify(manifest), manifest.mediaType)
  log(`pushed ${ref}`)
  return { ref, pushed: true }
}

runIfMain(import.meta.url, async () => {
  const [mode] = process.argv.slice(2)
  const app = checkApp(process.env.APP)
  // build-app-image passes its `platforms` input (default linux/arm64) to both modes.
  const arches = parsePlatforms(process.env.PLATFORMS)
  const names = arches.map((a) => a.toUpperCase()).join(' and ')
  if (mode === 'check') {
    const problems = checkWorkspace(await readFile('pnpm-workspace.yaml', 'utf8').catch(() => ''), { arches })
    if (problems.length) throw new Error(`pnpm-workspace.yaml can't build the ${names} image (docs/apps.md):\n${problems.map((p) => `- ${p}`).join('\n')}`)
    output('arches', arches.join(' '))
    output('amd64', String(arches.includes('amd64')))
    console.log(`${app}: pnpm-workspace.yaml installs ${names} packages`)
  } else if (mode === 'push') {
    const { awsImages } = await import('./lib/aws.mjs')
    const commit = checkCommit(process.env.COMMIT)
    const ecr = awsImages()
    const tars = { arm64: process.env.IMAGE_TAR, amd64: process.env.IMAGE_TAR_AMD64 }
    for (const arch of arches) {
      const { ref, pushed } = await pushImage({ ecr, app, commit, arch, imageTar: tars[arch] })
      summary(`${pushed ? 'Pushed' : 'Kept'} \`${ref}\``)
    }
  } else {
    throw new Error('usage: node appImage.mjs check|push')
  }
})
