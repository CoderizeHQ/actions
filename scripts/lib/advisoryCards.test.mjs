import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCards, processCards } from './advisoryCards.mjs'

const ghsa = 'GHSA-ph72-6qx5-m2gq'
function report() {
  return { runAt: '2026-12-31', repos: ['a', 'b', 'c'].map(repo => ({
    repo, advisories: [{ decision: 'flag', package: 'glob', ghsa, severity: 'moderate', title: 'Glob advisory',
      vulnerable: '<15', patched: '>=15', lowestPatched: '15.0.0', locked: ['14.1.1'], paths: [`common>${repo}>glob`] }],
  })) }
}

test('one decision covers three repos, their immediate dependents and a shared ancestor', () => {
  const source = report()
  const cards = buildCards(source)
  assert.equal(cards.length, 1)
  const { title, body } = cards[0].card
  assert.equal(title, `Advisory ${ghsa} (glob, moderate): no in-major fix in 3 repos`)
  for (const repo of source.repos) assert.ok(body.includes(`| ${repo.repo} | 14.1.1 | ${repo.repo} |`))
  assert.ok(body.includes(`'glob@<15': '^15.0.0' # ${ghsa}`))
  assert.ok(body.includes('audit-ignore.json'))
  assert.ok(body.includes('"expires": "2027-01-30"'))
  assert.ok(body.includes('"via": "common"'))
  source.repos[1].advisories[0].paths.push('other>glob')
  assert.doesNotMatch(buildCards(source)[0].card.body, /audit-ignore-global/)
})

test('an unpatched advisory offers only the dated ignore', () => {
  const source = report()
  for (const repo of source.repos) Object.assign(repo.advisories[0], { patched: '', lowestPatched: undefined })
  const { body } = buildCards(source)[0].card
  assert.match(body, /no patched release/)
  assert.doesNotMatch(body, /override|~~~yaml/)
  assert.match(body, /\(b\) Add/)
})

test('card filing needs both flags and ledger configuration', async () => {
  const source = report()
  const unexpected = () => assert.fail('unexpected network request')
  await processCards(source, { write: true }, {}, unexpected, () => {})
  assert.equal(source.repos[0].advisories[0].card, 'dry-run')
  for (const env of [{ WORK_LEDGER_URL: 'http://example.test' }, { WORK_LEDGER_TOKEN: 'test-secret' }]) {
    await assert.rejects(processCards(source, { cards: true }, env, unexpected),
      { message: '--cards requires WORK_LEDGER_URL and WORK_LEDGER_TOKEN' })
  }
})

test('open Build title prevents creation, and dry runs only list', async () => {
  const env = { WORK_LEDGER_URL: 'https://example.test/mcp', WORK_LEDGER_TOKEN: 'test-secret' }
  for (const [exists, write, status] of [[true, true, 'exists:W-12'], [false, false, 'dry-run'], [false, true, 'W-13']]) {
    const calls = []
    const request = async (url, options) => {
      assert.equal(url, env.WORK_LEDGER_URL)
      assert.equal(options.headers.authorization, 'Bearer test-secret')
      const { id, method, params } = JSON.parse(options.body)
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      let result = { protocolVersion: '2025-03-26' }
      if (method === 'tools/call') {
        calls.push(params.name)
        assert.equal(params.arguments.window, 'Build')
        result = { structuredContent: params.name === 'list_cards'
          ? { cards: exists ? [{ id: 'W-12', title: 'Review ' + ghsa }] : [] } : { id: 'W-13' } }
      }
      return Response.json({ id, result })
    }
    const source = report()
    await processCards(source, { cards: true, write }, env, request, () => {})
    assert.deepEqual(calls, status === 'W-13' ? ['list_cards', 'create_card'] : ['list_cards'])
    assert.ok(source.repos.every(repo => repo.advisories[0].card === status))
  }
})
