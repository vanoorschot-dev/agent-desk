import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STALE_MS, createEventStore, parseAgentEvent } from '../src/events.js'
import { NOW, agentEvent, ago, rang } from './helpers.js'

const body = (over = {}) => JSON.stringify({ kind: 'session_start', session: 'abc-123', agentType: null, repo: 'vanoorschot-dev/agent-desk', at: ago(1), data: {}, ...over })

function storeWith(list) {
  const store = createEventStore()
  for (const e of list) store.apply(agentEvent(e))
  return store
}

const done = (at, result) => ({ kind: 'doorbell_done', session: null, at, data: { result } })

test('keeps only names and states of a good event', () => {
  const e = parseAgentEvent(body({ data: { prompt: 'secret plans', tool_input: 'rm -rf' }, extra: 'dropped' }), NOW)
  assert.deepEqual(e, { kind: 'session_start', session: 'abc-123', agentType: null, repo: 'vanoorschot-dev/agent-desk', at: ago(1), data: {} })
})

test('doorbell events need no session; agent events do', () => {
  assert.equal(parseAgentEvent(body({ kind: 'doorbell_rang', session: null }), NOW).session, null)
  assert.throws(() => parseAgentEvent(body({ session: null }), NOW), /missing session/)
})

test('refuses bad events', () => {
  const bad = [
    'not json',
    body({ kind: 'prompt' }),
    body({ session: 'has spaces' }),
    body({ agentType: 'Explore' }),
    body({ repo: '../etc/passwd' }),
    body({ at: 'yesterday' }),
    body({ kind: 'limits', data: null }),
    body({ kind: 'limits', data: { fiveHour: { usedPct: 120, resetsAt: ago(-60) } } }),
    body({ kind: 'limits', data: { fiveHour: { usedPct: 5, resetsAt: 'soon' } } }),
    JSON.stringify({ kind: 'stop', session: 'a', at: ago(1), pad: 'x'.repeat(5000) })
  ]
  for (const b of bad) assert.throws(() => parseAgentEvent(b, NOW))
})

test('the security officer is a known agent type', () => {
  assert.equal(parseAgentEvent(body({ kind: 'subagent_start', agentType: 'security-officer' }), NOW).agentType, 'security-officer')
})

test('the platform optimizer is a known agent type and works until his stop', () => {
  assert.equal(parseAgentEvent(body({ kind: 'subagent_start', agentType: 'platform-optimizer' }), NOW).agentType, 'platform-optimizer')
  const store = storeWith([{ kind: 'subagent_start', agentType: 'platform-optimizer', at: ago(4) }])
  assert.deepEqual(store.view(NOW).roles['platform-optimizer'], { state: 'working', since: ago(4), lastSignOfLifeAt: ago(4) })
  store.apply(agentEvent({ kind: 'subagent_stop', agentType: 'platform-optimizer', at: ago(1) }))
  assert.deepEqual(store.view(NOW).roles['platform-optimizer'], { state: 'idle', since: ago(1), lastSignOfLifeAt: null })
})

test('a doorbell run keeps only its result, ok or failed', () => {
  const doneWith = (data) => parseAgentEvent(body({ kind: 'doorbell_done', session: null, data }), NOW).data
  assert.deepEqual(doneWith({ result: 'failed', summary: 'secret' }), { result: 'failed' })
  assert.deepEqual(doneWith({ result: 'ok' }), { result: 'ok' })
  assert.deepEqual(doneWith({ result: 'maybe' }), { result: null })
  assert.deepEqual(doneWith(undefined), { result: null })
})

test('limits keep the two windows; a missing window is null', () => {
  const e = parseAgentEvent(body({ kind: 'limits', session: null, data: { fiveHour: { usedPct: 23.5, resetsAt: '2026-12-16T14:00:00Z' } } }), NOW)
  assert.deepEqual(e.data, { fiveHour: { usedPct: 23.5, resetsAt: '2026-12-16T14:00:00.000Z' }, sevenDay: null })
})

test('a time in the future counts as now', () => {
  assert.equal(parseAgentEvent(body({ at: ago(-30) }), NOW).at, new Date(NOW).toISOString())
})

test('nothing is known right after a restart', () => {
  const { roles, lastRunResult } = createEventStore().view(NOW)
  assert.deepEqual(roles.assistant, { state: 'idle', since: null, lastSignOfLifeAt: null })
  assert.equal(lastRunResult, null)
})

test('an empty session alone is not work', () => {
  // Remote Control opens an empty session by itself after VM 100 restarts.
  const store = storeWith([{ session: 'empty', at: ago(60) }])
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'idle', since: null, lastSignOfLifeAt: null })
  assert.equal(store.nextUpdateAt(NOW), null)
})

test('an empty session does not hide the work in another session', () => {
  const store = storeWith([
    { session: 'empty', at: ago(60) },
    { session: 'real', at: ago(10) },
    { session: 'real', kind: 'subagent_start', agentType: 'worker', at: ago(5) }
  ])
  const { roles } = store.view(NOW)
  assert.deepEqual(roles.assistant, { state: 'working', since: ago(5), lastSignOfLifeAt: ago(5) })
  assert.equal(roles.worker.state, 'working')
  store.apply(agentEvent({ session: 'real', kind: 'subagent_stop', agentType: 'worker', at: ago(2) }))
  assert.equal(store.view(NOW).roles.assistant.state, 'idle')
})

test('the Secretary works from doorbell_rang until doorbell_done', () => {
  const store = storeWith([rang(ago(10))])
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'working', since: ago(10), lastSignOfLifeAt: ago(10) })
  // During the run, any event of a session is a sign of life.
  store.apply(agentEvent({ session: 'doorbell-session', kind: 'stop', at: ago(4) }))
  assert.equal(store.view(NOW).roles.assistant.lastSignOfLifeAt, ago(4))
  store.apply(agentEvent(done(ago(2), 'ok')))
  const after = store.view(NOW)
  assert.deepEqual(after.roles.assistant, { state: 'idle', since: ago(2), lastSignOfLifeAt: null })
  assert.equal(after.lastRunResult, 'ok')
})

test('a failed run is remembered until the next run starts', () => {
  const store = storeWith([rang(ago(30)), done(ago(20), 'failed')])
  assert.equal(store.view(NOW).lastRunResult, 'failed')
  store.apply(agentEvent(rang(ago(1))))
  assert.equal(store.view(NOW).lastRunResult, null)
})

test('a subagent in a session Sebastiaan started himself counts as the Secretary at work', () => {
  const store = storeWith([{ at: ago(10) }, { kind: 'subagent_start', agentType: null, at: ago(8) }])
  assert.equal(store.view(NOW).roles.assistant.state, 'working')
  store.apply(agentEvent({ kind: 'subagent_stop', agentType: null, at: ago(3) }))
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'idle', since: ago(3), lastSignOfLifeAt: null })
})

test('worker, reviewer and security officer work from subagent start until subagent stop', () => {
  const store = storeWith([
    { kind: 'subagent_start', agentType: 'worker', at: ago(9) },
    { kind: 'subagent_stop', agentType: 'worker', at: ago(5) },
    { kind: 'subagent_start', agentType: 'reviewer', at: ago(4) },
    { kind: 'subagent_start', agentType: 'security-officer', at: ago(3) }
  ])
  const { roles } = store.view(NOW)
  assert.deepEqual(roles.worker, { state: 'idle', since: ago(5), lastSignOfLifeAt: null })
  assert.equal(roles.reviewer.state, 'working')
  assert.deepEqual(roles['security-officer'], { state: 'working', since: ago(3), lastSignOfLifeAt: ago(3) })
})

test('a stop while a subagent runs in the background leaves the subagent working', () => {
  // Stop ends the main agent's turn; a background subagent goes on, and its
  // SubagentStop (an async hook) can arrive later.
  const store = storeWith([
    { kind: 'subagent_start', agentType: 'worker', at: ago(9) },
    { kind: 'stop', at: ago(8) }
  ])
  assert.equal(store.view(NOW).roles.worker.state, 'working')
  assert.equal(store.view(NOW).roles.assistant.state, 'working')
  store.apply(agentEvent({ kind: 'subagent_stop', agentType: 'worker', at: ago(2) }))
  assert.equal(store.view(NOW).roles.worker.state, 'idle')
  assert.equal(store.view(NOW).roles.worker.since, ago(2))
})

test('the end of a session ends its subagents', () => {
  const ended = storeWith([{ kind: 'subagent_start', agentType: 'worker', at: ago(9) }, { kind: 'session_end', at: ago(3) }])
  assert.equal(ended.view(NOW).roles.worker.state, 'idle')
  assert.equal(ended.view(NOW).roles.assistant.state, 'idle')
})

test('a subagent stop after a restart is news about that role', () => {
  // The worker started before the desk restarted: idle since its stop.
  const store = storeWith([{ kind: 'subagent_stop', agentType: 'worker', at: ago(3) }])
  assert.deepEqual(store.view(NOW).roles.worker, { state: 'idle', since: ago(3), lastSignOfLifeAt: null })
  assert.equal(store.view(NOW).roles.reviewer.since, null)
})

test('two sessions: a role stays working until both are done', () => {
  const store = storeWith([
    { session: 'a', kind: 'subagent_start', agentType: 'worker', at: ago(10) },
    { session: 'b', kind: 'subagent_start', agentType: 'worker', at: ago(8) },
    { session: 'a', kind: 'subagent_stop', agentType: 'worker', at: ago(5) }
  ])
  assert.equal(store.view(NOW).roles.worker.state, 'working')
  assert.equal(store.view(NOW).roles.worker.since, ago(10))
})

test('a run without a sign of life for 20 minutes is stale, and an event makes it working again', () => {
  const store = storeWith([rang(ago(30))])
  assert.equal(store.view(NOW - 11 * 60_000).roles.assistant.state, 'working')
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'stale', since: ago(10), lastSignOfLifeAt: ago(30) })
  store.apply(agentEvent({ session: 'x', kind: 'session_start', at: ago(1) }))
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'working', since: ago(1), lastSignOfLifeAt: ago(1) })
})

test('the next update: when a working role turns stale, then when its text changes', () => {
  assert.equal(createEventStore().nextUpdateAt(NOW), null)
  const store = storeWith([{ kind: 'subagent_start', agentType: 'worker', at: ago(5) }])
  const lastAt = Date.parse(ago(5))
  assert.equal(store.nextUpdateAt(NOW), lastAt + STALE_MS)
  // 25.5 minutes without a sign of life: every whole minute, next at 26.
  assert.equal(store.nextUpdateAt(lastAt + 25.5 * 60_000), lastAt + 26 * 60_000)
  // After an hour the text says hours ("1 h" until 1.5 h, then "2 h"):
  // only push when that changes.
  assert.equal(store.nextUpdateAt(lastAt + 70 * 60_000), lastAt + 90 * 60_000)
  assert.equal(store.nextUpdateAt(lastAt + 100 * 60_000), lastAt + 150 * 60_000)
  store.apply(agentEvent({ kind: 'subagent_stop', agentType: 'worker', at: ago(1) }))
  assert.equal(store.nextUpdateAt(NOW), null)
})

test('a session or run that never ended is forgotten after a day', () => {
  const store = storeWith([
    { session: 'crashed', kind: 'subagent_start', agentType: 'worker', at: ago(26 * 60) },
    rang(ago(25 * 60)),
    { session: 'other', kind: 'session_start', at: ago(1) }
  ])
  assert.equal(store.view(NOW).roles.worker.state, 'idle')
  assert.equal(store.view(NOW).roles.assistant.state, 'idle')
})

test('recent keeps the last 20 events, newest first, without other subagents or limits', () => {
  const list = Array.from({ length: 25 }, (_, i) => rang(ago(30 - i)))
  list.push({ kind: 'subagent_start', agentType: null, at: ago(2) })
  list.push({ kind: 'limits', session: null, at: ago(1), data: { fiveHour: null, sevenDay: null } })
  const { recent, limits } = storeWith(list).view(NOW)
  assert.equal(recent.length, 20)
  assert.equal(recent[0].at, ago(6))
  assert.deepEqual(Object.keys(recent[0]).sort(), ['agentType', 'at', 'data', 'kind', 'repo'])
  assert.deepEqual(limits, { fiveHour: null, sevenDay: null, asOf: ago(1) })
})
