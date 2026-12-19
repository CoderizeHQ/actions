import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// pnpm/setup has no retry of its own, and a one-off failure fetching Node's index (ERR_PNPM_FETCH_NODE_INDEX_FAILED)
// failed a deploy and two releases. So every "Setup pnpm and Node" step may fail once (continue-on-error) and is
// followed by an identical retry that runs only then; if the retry fails too, the job fails there.

const EXPECTED = {
  'android-build.yml': 1,
  'axe.yml': 1,
  'build-app-image.yml': 2,
  'ci-node.yml': 1,
  'ci-site.yml': 1,
  'deploy-app.yml': 1,
  'deploy-preview.yml': 3,
  'publish-downloads.yml': 1,
  'refresh-build.yml': 1,
  'release.yml': 2,
  'tag-app-release.yml': 1,
}

const NAME = 'Setup pnpm and Node'
const RETRY = 'Setup pnpm and Node (retry)'

// Every step named `name` in a workflow: its job, its `- name:` line's index, and its body (the lines indented under it).
const stepsNamed = (lines, name) => {
  const found = []
  lines.forEach((line, i) => {
    const m = /^(\s+)- name: (.+)$/.exec(line)
    if (!m || m[2] !== name) return
    const key = `${m[1]}  `
    const body = []
    let j = i + 1
    while (j < lines.length && lines[j].startsWith(key)) body.push(lines[j++])
    let job
    for (let k = i; k >= 0 && !job; k--) job = /^  ([A-Za-z0-9_-]+):$/.exec(lines[k])?.[1]
    found.push({ index: i, indent: m[1], key, body, end: j, job })
  })
  return found
}

// A key's value in a step body (its own level only), or undefined.
const field = (step, name) =>
  step.body
    .find((l) => l.startsWith(`${step.key}${name}:`))
    ?.slice(`${step.key}${name}:`.length)
    .trim()

// The `with:` block: the `with:` line and the lines indented under it.
const withBlock = (step) => {
  const start = step.body.indexOf(`${step.key}with:`)
  if (start === -1) return []
  const block = [step.body[start]]
  for (let i = start + 1; i < step.body.length && step.body[i].startsWith(`${step.key}  `); i++)
    block.push(step.body[i])
  return block
}

const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8').split(/\r?\n/)

for (const [file, count] of Object.entries(EXPECTED)) {
  test(`${file}: each "${NAME}" step may fail once and is retried by an identical step`, () => {
    const lines = read(file)
    const originals = stepsNamed(lines, NAME)
    assert.equal(originals.length, count, `${count} "${NAME}" step(s) in ${file}`)
    assert.equal(stepsNamed(lines, RETRY).length, count, `one retry per setup step in ${file}`)

    const idsByJob = {}
    for (const step of originals) {
      const where = `${file}:${step.index + 1}`
      const id = field(step, 'id')
      assert.match(id ?? '', /^[A-Za-z_][A-Za-z0-9_-]*$/, `${where} has an id`)
      assert.ok(!(idsByJob[step.job] ??= new Set()).has(id), `${where}: id ${id} is unique in job ${step.job}`)
      idsByJob[step.job].add(id)
      assert.equal(field(step, 'continue-on-error'), 'true', `${where} has continue-on-error: true`)
      const uses = field(step, 'uses')
      assert.match(uses ?? '', /^pnpm\/setup@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${where} is pinned to a commit SHA`)

      // The next step (after blank lines) is the retry.
      let next = step.end
      while (next < lines.length && lines[next].trim() === '') next++
      assert.equal(lines[next], `${step.indent}- name: ${RETRY}`, `${where} is directly followed by its retry`)
      const retry = stepsNamed(lines.slice(next), RETRY)[0]
      assert.equal(
        field(retry, 'if'),
        `steps.${id}.outcome == 'failure'`,
        `${where}: the retry runs only when ${id} failed`,
      )
      assert.equal(field(retry, 'uses'), uses, `${where}: the retry uses the same pinned action`)
      assert.deepEqual(withBlock(retry), withBlock(step), `${where}: the retry has the same with: block`)
      assert.equal(field(retry, 'continue-on-error'), undefined, `${where}: a failed retry fails the job`)
    }
  })
}

test(`there are ${Object.values(EXPECTED).reduce((a, b) => a + b)} "${NAME}" steps in all, every one retried`, () => {
  const total = Object.keys(EXPECTED).reduce((sum, file) => sum + stepsNamed(read(file), NAME).length, 0)
  assert.equal(total, 15)
})
