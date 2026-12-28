import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UNKNOWN, createVmUpdateStore, parseVmUpdate } from '../src/vmupdate.js'
import { NOW, ago, vmUpdateBody } from './helpers.js'

const REQUEST = 'a'.repeat(40)
const INSTALLED = 'b'.repeat(40)

const parse = (over) => parseVmUpdate(JSON.stringify(vmUpdateBody(over)))

test('a good state is kept with only its own fields', () => {
  assert.deepEqual(parse({ code: '123456', url: 'https://example.test/approve', title: 'A card' }), vmUpdateBody())
  // a fraction of a second is fine, and kept as an ISO time
  assert.equal(parse({ checkedAt: '2026-12-16T11:59:00.123456Z' }).checkedAt, '2026-12-16T11:59:00.123Z')
  assert.equal(parse({ checkedAt: '2026-12-16T11:59:00Z' }).checkedAt, '2026-12-16T11:59:00.000Z')
})

test('every state, mode and reason the updater may send', () => {
  for (const state of ['idle', 'waiting', 'installing', 'installed', 'failed', 'put_back', 'cancelled']) assert.equal(parse({ state }).state, state)
  for (const mode of ['install', 'dry-run', 'test']) assert.equal(parse({ mode }).mode, mode)
  assert.equal(parse({ state: 'idle', mode: null }).mode, null)
  for (const state of ['failed', 'put_back', 'cancelled']) {
    for (const reason of ['check_failed', 'check_not_started', 'answer_refused', 'expired', 'master_changed', 'unreachable', 'other']) assert.equal(parse({ state, reason }).reason, reason)
  }
  assert.equal(parse({ requestCommit: null, installedCommit: null }).requestCommit, null)
})

test('a bad value in any field is refused', () => {
  const bad = [
    [{ version: 2 }, /unknown version/],
    [{ version: '1' }, /unknown version/],
    [{ state: 'approved' }, /bad state/],
    [{ state: undefined }, /bad state/],
    [{ mode: 'force' }, /bad mode/],
    // no mode only when nothing runs
    [{ mode: null }, /bad mode/],
    [{ mode: undefined, state: 'idle' }, /bad mode/],
    [{ requestCommit: 'A'.repeat(40) }, /bad requestCommit/],
    [{ requestCommit: 'a'.repeat(39) }, /bad requestCommit/],
    [{ requestCommit: 'a'.repeat(41) }, /bad requestCommit/],
    [{ requestCommit: undefined }, /bad requestCommit/],
    [{ installedCommit: 'main' }, /bad installedCommit/],
    [{ installedCommit: 12 }, /bad installedCommit/],
    [{ reason: 'because' }, /bad reason/],
    [{ reason: undefined }, /bad reason/],
    // a reason only with failed, put_back or cancelled
    [{ state: 'installed', reason: 'other' }, /bad reason/],
    [{ checkedAt: '2026-12-16T12:00:00+01:00' }, /bad checkedAt/],
    [{ checkedAt: '2026-12-16 12:00:00Z' }, /bad checkedAt/],
    [{ checkedAt: '2026-02-30T12:00:00Z' }, /bad checkedAt/],
    [{ checkedAt: null }, /bad checkedAt/],
    [{ sentAt: 'yesterday' }, /bad sentAt/],
    [{ sentAt: undefined }, /bad sentAt/]
  ]
  for (const [over, error] of bad) assert.throws(() => parse(over), error, JSON.stringify(over))
  assert.throws(() => parseVmUpdate('nonsense'), /not JSON/)
  assert.throws(() => parseVmUpdate('null'), /unknown version/)
  assert.throws(() => parseVmUpdate('[1]'), /unknown version/)
})

test('a body over 2 KB is refused, even when it is otherwise good', () => {
  const body = JSON.stringify({ ...vmUpdateBody(), padding: 'x'.repeat(2048) })
  assert.throws(() => parseVmUpdate(body), /body too large/)
  const justFits = JSON.stringify({ ...vmUpdateBody(), padding: '' })
  const padded = JSON.stringify({ ...vmUpdateBody(), padding: 'x'.repeat(2048 - Buffer.byteLength(justFits)) })
  assert.equal(Buffer.byteLength(padded), 2048)
  assert.equal(parseVmUpdate(padded).state, 'waiting')
})

test('unknown when nothing came, when older than 5 minutes, or more than 1 minute ahead', () => {
  const store = createVmUpdateStore()
  assert.deepEqual(store.view(NOW), UNKNOWN)
  assert.equal(store.nextChangeAt(NOW), null)

  const at = (checkedAt) => {
    store.save(parse({ state: 'installed', checkedAt }))
    return store.view(NOW).state
  }
  assert.equal(at(ago(5)), 'installed')
  assert.equal(at(new Date(NOW - 5 * 60_000 - 1).toISOString()), 'unknown')
  assert.equal(at(ago(60)), 'unknown')
  assert.equal(at(new Date(NOW + 60_000).toISOString()), 'installed')
  assert.equal(at(new Date(NOW + 60_000 + 1000).toISOString()), 'unknown')
  // an unknown state shows nothing of the last one, so never "installed"
  at(ago(6))
  assert.deepEqual(store.view(NOW), UNKNOWN)
})

test('the view has the state and its commits, and when it changes by itself', () => {
  const store = createVmUpdateStore()
  store.save(parse({ checkedAt: ago(2) }))
  assert.deepEqual(store.view(NOW), { state: 'waiting', mode: 'install', requestCommit: REQUEST, installedCommit: INSTALLED, reason: null, checkedAt: ago(2) })
  // believed until 5 minutes after it was checked
  assert.equal(store.nextChangeAt(NOW), NOW + 3 * 60_000)
  // a time ahead: when it comes within a minute
  store.save(parse({ checkedAt: new Date(NOW + 10 * 60_000).toISOString() }))
  assert.equal(store.nextChangeAt(NOW), NOW + 9 * 60_000)
  // too old: it won't change any more
  store.save(parse({ checkedAt: ago(10) }))
  assert.equal(store.nextChangeAt(NOW), null)
})
