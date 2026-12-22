import assert from 'node:assert/strict'
import { test } from 'node:test'

import { auditConfigProblems, judgeAudit, onlyVia, readIgnores } from './auditCheck.mjs'

const TODAY = '2026-11-14'
const ok = { id: 'GHSA-29mw-wpgm-hmr9', reason: 'only the build uses it; nothing reaches the shipped site', expires: '2026-12-31' }

test('an ignore needs an advisory id, a reason and a date that has not passed', () => {
  assert.deepEqual(readIgnores([ok], TODAY), { ids: new Set([ok.id]), via: new Map(), problems: [] })
  assert.match(readIgnores([{ ...ok, id: 'CVE-2020-8203' }], TODAY).problems[0], /GitHub advisory id/)
  assert.match(readIgnores([{ ...ok, reason: '' }], TODAY).problems[0], /needs a reason/)
  assert.match(readIgnores([{ ...ok, expires: undefined }], TODAY).problems[0], /needs an expiry date/)
  assert.match(readIgnores([{ ...ok, expires: '31/12/2026' }], TODAY).problems[0], /needs an expiry date/)
  assert.match(readIgnores([{ ...ok, expires: '2026-11-13' }], TODAY).problems[0], /expired on 2026-11-13/)
  assert.deepEqual(readIgnores([{ ...ok, expires: TODAY }], TODAY).problems, []) // the last day still counts
  assert.match(readIgnores([ok, ok], TODAY).problems[0], /listed twice/)
  assert.match(readIgnores({ ignore: [] }, TODAY).problems[0], /must be a JSON array/)
})

test("pnpm's own audit ignores are refused", () => {
  assert.deepEqual(auditConfigProblems({ pnpm: {} }, 'packages:\n  - apps/*\n'), [])
  assert.equal(auditConfigProblems({ pnpm: { auditConfig: { ignoreGhsas: ['GHSA-x'] } } }, 'auditConfig:\n  ignoreCves: []\n').length, 2)
})

test('moderate and above fail unless ignored; low and info never do', () => {
  const advisory = (id, severity) => ({ github_advisory_id: id, severity, module_name: 'lodash', title: 't', patched_versions: '>=4.17.21', findings: [{ version: '4.17.20' }] })
  const report = {
    advisories: {
      1: advisory('GHSA-29mw-wpgm-hmr9', 'moderate'),
      2: advisory('GHSA-35jh-r3h4-6jhm', 'high'),
      3: advisory('GHSA-p6mc-m468-83gw', 'low'),
    },
  }
  const r = judgeAudit(report, new Set(['GHSA-29mw-wpgm-hmr9', 'GHSA-jf85-cpcp-j695']))
  assert.equal(r.failing.length, 1)
  assert.match(r.failing[0], /lodash 4\.17\.20: GHSA-35jh-r3h4-6jhm \[high\]/)
  assert.equal(r.skipped.length, 1)
  assert.deepEqual(r.unused, ['GHSA-jf85-cpcp-j695'])
  assert.deepEqual(judgeAudit({ advisories: {} }, new Set()), { failing: [], skipped: [], unused: [] })
})

test('a fleet-wide ignore needs via, the package every path must run through', () => {
  const g = { ...ok, via: 'svgo' }
  const read = readIgnores([g], TODAY, { global: true })
  assert.deepEqual(read.problems, [])
  assert.equal(read.via.get(g.id), 'svgo')
  assert.match(readIgnores([ok], TODAY, { global: true }).problems[0], /audit-ignore-global\.json\[0\]: .* needs via/)
  assert.match(readIgnores([{ ...g, via: 'not a package!' }], TODAY, { global: true }).problems[0], /needs via/)
  assert.match(readIgnores([{ ...g, expires: '2026-11-13' }], TODAY, { global: true }).problems[0], /expired on 2026-11-13/)
  assert.deepEqual(readIgnores([ok], TODAY).via, new Map()) // a repo's own file never needs via
})

test('a fleet-wide ignore applies only where every path runs through via', () => {
  const finding = (...paths) => ({ version: '7.0.0', paths })
  const advisory = (...paths) => ({
    github_advisory_id: 'GHSA-2xp8-p559-r942', severity: 'moderate', module_name: 'css-what', title: 't',
    patched_versions: '>=8.1.0', findings: [finding(...paths)],
  })
  const viaSvgo = advisory('apps__web>astro>svgo>css-what', 'apps__web>astro>svgo>css-select>css-what')
  const alsoDirect = advisory('apps__web>astro>svgo>css-what', 'apps__api>cheerio>css-what')
  assert.equal(onlyVia(viaSvgo, 'svgo'), true)
  assert.equal(onlyVia(alsoDirect, 'svgo'), false)
  assert.equal(onlyVia(advisory('.>svgo-plugin>css-what'), 'svgo'), false) // a whole segment, not a prefix
  assert.equal(onlyVia(advisory('.>svgo'), 'svgo'), false) // via must sit above the package, not be it
  assert.equal(onlyVia({ findings: [] }, 'svgo'), false)

  const globals = new Map([['GHSA-2xp8-p559-r942', 'svgo']])
  const passed = judgeAudit({ advisories: { 1: viaSvgo } }, new Set(), globals)
  assert.deepEqual(passed.failing, [])
  assert.match(passed.skipped[0], /fleet-wide, via svgo/)
  assert.deepEqual(passed.unused, []) // a fleet-wide entry that doesn't apply here is never "unused" in a repo

  const failed = judgeAudit({ advisories: { 1: alsoDirect } }, new Set(), globals)
  assert.match(failed.failing[0], /covers it only via svgo, and a path here avoids it/)

  // The repo's own ignore still wins on its own terms.
  assert.deepEqual(judgeAudit({ advisories: { 1: alsoDirect } }, new Set(['GHSA-2xp8-p559-r942']), globals).failing, [])
})

test('the fleet-wide domutils ignores hold through 2027-02-01 and fail the gate after it', async () => {
  const { readFile } = await import('node:fs/promises')
  const list = JSON.parse(await readFile(new URL('../audit-ignore-global.json', import.meta.url), 'utf8'))
  const domutils = ['GHSA-42h4-gpjh-8xhf', 'GHSA-5pwf-qwq7-cwxj', 'GHSA-f3vc-4w2g-4762', 'GHSA-pvqx-4ghw-x6gp', 'GHSA-qx47-vpjg-465w', 'GHSA-67qx-9g9r-35qr']
  const entries = list.filter((e) => domutils.includes(e.id))
  assert.equal(entries.length, domutils.length)
  for (const e of entries) {
    assert.equal(e.via, 'svgo')
    assert.equal(e.expires, '2027-02-01')
  }

  // The whole shipped file is valid today and on the last day; the day after, each domutils entry fails the gate.
  assert.deepEqual(readIgnores(list, TODAY, { global: true }).problems, [])
  const lastDay = readIgnores(list, '2027-02-01', { global: true })
  assert.deepEqual(lastDay.problems, [])
  const after = readIgnores(list, '2027-02-02', { global: true })
  assert.equal(after.problems.length, domutils.length)
  for (const id of domutils) assert.ok(after.problems.some((p) => p.includes(`the ignore for ${id} expired on 2027-02-01`)))

  // Before the date, a domutils advisory reached only through svgo is skipped; one reached another way still fails.
  const advisory = (id, ...paths) => ({
    github_advisory_id: id, severity: id === 'GHSA-42h4-gpjh-8xhf' ? 'high' : 'moderate', module_name: 'domutils', title: 't',
    patched_versions: '>=4.1.0', findings: [{ version: '3.2.2', paths }],
  })
  const viaSvgo = Object.fromEntries(domutils.map((id, i) => [i, advisory(id, 'apps__web>astro>svgo>css-select>domutils')]))
  const passed = judgeAudit({ advisories: viaSvgo }, new Set(), lastDay.via)
  assert.deepEqual(passed.failing, [])
  assert.equal(passed.skipped.length, domutils.length)
  const elsewhere = { 1: advisory('GHSA-42h4-gpjh-8xhf', 'apps__web>astro>svgo>css-select>domutils', 'apps__api>cheerio>domutils') }
  assert.match(judgeAudit({ advisories: elsewhere }, new Set(), lastDay.via).failing[0], /domutils 3\.2\.2: GHSA-42h4-gpjh-8xhf \[high\].*covers it only via svgo/)
})
