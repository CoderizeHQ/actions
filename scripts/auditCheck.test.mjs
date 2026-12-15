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
