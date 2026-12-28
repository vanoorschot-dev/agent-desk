import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isOk, readHealth, uptimeFromFlips } from '../src/healthchecks.js'
import { NOW, testConfig } from './helpers.js'

const DAY = 24 * 3600 * 1000
const at = (msAgo) => new Date(NOW - msAgo).toISOString()

test('uptime without flips follows the current state', () => {
  assert.equal(uptimeFromFlips([], 'up', NOW), 100)
  assert.equal(uptimeFromFlips([], 'down', NOW), 0)
})

test('uptime counts the time between going down and coming back', () => {
  // down for 3 days in the window
  const flips = [
    { timestamp: at(10 * DAY), up: 0 },
    { timestamp: at(7 * DAY), up: 1 }
  ]
  assert.equal(uptimeFromFlips(flips, 'up', NOW), 90)
})

test('uptime counts a check that is still down', () => {
  assert.equal(uptimeFromFlips([{ timestamp: at(3 * DAY), up: 0 }], 'down', NOW), 90)
})

test('a flip up at the start means it was down before', () => {
  assert.equal(uptimeFromFlips([{ timestamp: at(27 * DAY), up: 1 }], 'up', NOW), 90)
})

test('which statuses count as fine', () => {
  assert.equal(isOk('up'), true)
  assert.equal(isOk('grace'), true)
  assert.equal(isOk('down'), false)
})

test('reads checks and their uptime with the API key', async () => {
  const seen = []
  const fetchImpl = async (url, opts) => {
    seen.push([url, opts.headers['X-Api-Key']])
    if (url.endsWith('/checks/')) return { ok: true, json: async () => ({ checks: [{ name: 'web vm', status: 'up', last_ping: at(60000), unique_key: 'abc' }, { name: 'old', status: 'up' }] }) }
    return { ok: true, json: async () => [] }
  }
  const out = await readHealth(testConfig({ healthchecksKey: 'k' }), { fetchImpl, now: NOW, log: { warn() {} }, problems: new Map() })
  assert.deepEqual(out[0], { name: 'web vm', status: 'up', lastPing: at(60000), uptime: 100 })
  assert.equal(out[1].uptime, null)
  assert.ok(seen.every(([, key]) => key === 'k'))
  assert.match(seen[1][0], /checks\/abc\/flips\/\?seconds=2592000/)
})

test('the updater\'s message check is no server tile; its run check and look-alikes still are', async () => {
  const seen = []
  const names = ['vm 100 update message', 'vm 100 update', 'VM 100 update message', 'vm 100 update message 2']
  const fetchImpl = async (url) => {
    seen.push(url)
    if (url.endsWith('/checks/')) return { ok: true, json: async () => ({ checks: names.map((name, i) => ({ name, status: 'down', unique_key: `k${i}` })) }) }
    return { ok: true, json: async () => [] }
  }
  const out = await readHealth(testConfig({ healthchecksKey: 'k' }), { fetchImpl, now: NOW, log: { warn() {} }, problems: new Map() })
  // only the exact name is left out, and its flips aren't even read
  assert.deepEqual(out.map((c) => c.name), ['vm 100 update', 'VM 100 update message', 'vm 100 update message 2'])
  assert.ok(!seen.some((url) => url.includes('/k0/')))
})

test('a failing flips call leaves uptime unknown, a failing list throws', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/checks/')) return { ok: true, json: async () => ({ checks: [{ name: 'x', status: 'up', uuid: 'u' }] }) }
    throw new Error('network')
  }
  const out = await readHealth(testConfig({ healthchecksKey: 'k' }), { fetchImpl, now: NOW, log: { warn() {} }, problems: new Map() })
  assert.equal(out[0].uptime, null)
  await assert.rejects(readHealth(testConfig({ healthchecksKey: 'k' }), { fetchImpl: async () => ({ ok: false, status: 401 }) }), /401/)
})

test('no key, no health', async () => {
  assert.equal(await readHealth(testConfig()), null)
})

test('an unknown uptime is logged once per reason, without the key or id', async () => {
  const warnings = []
  const log = { warn: (m) => warnings.push(m) }
  const problems = new Map()
  let flipsStatus = 403
  const fetchImpl = async (url) => {
    if (url.endsWith('/checks/')) return { ok: true, json: async () => ({ checks: [{ name: 'web vm', status: 'up', unique_key: 'secret-id' }, { name: 'no id', status: 'up' }] }) }
    if (flipsStatus === 'object') return { ok: true, json: async () => ({ flips: [] }) }
    return flipsStatus === 200 ? { ok: true, json: async () => [] } : { ok: false, status: flipsStatus }
  }
  const run = () => readHealth(testConfig({ healthchecksKey: 'the-key' }), { fetchImpl, now: NOW, log, problems })

  await run()
  await run()
  assert.deepEqual(warnings, [
    'agent-desk: uptime unknown for "web vm": flips answered 403',
    'agent-desk: uptime unknown for "no id": no uuid or unique_key in the checks list'
  ])

  flipsStatus = 'object'
  const out = await run()
  assert.equal(out[0].uptime, null)
  assert.equal(warnings.at(-1), 'agent-desk: uptime unknown for "web vm": flips answer is not a list')

  flipsStatus = 200
  assert.equal((await run())[0].uptime, 100)
  flipsStatus = 403
  await run()
  assert.equal(warnings.at(-1), 'agent-desk: uptime unknown for "web vm": flips answered 403')
  assert.ok(warnings.every((w) => !w.includes('the-key') && !w.includes('secret-id')))
})
