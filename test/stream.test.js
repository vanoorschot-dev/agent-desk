import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createFeedStream } from '../src/stream.js'

const feeds = { owner: { viewer: 'owner' }, public: { viewer: 'public' } }

// Just enough of a request and a response to watch what the stream writes.
function connection() {
  const req = new EventEmitter()
  const res = {
    head: null,
    written: [],
    ended: false,
    writeHead(status, headers) {
      this.head = { status, headers }
    },
    flushHeaders() {},
    write(text) {
      this.written.push(text)
    },
    end() {
      this.ended = true
    }
  }
  return { req, res }
}

test('each connection gets its own feed on every change', () => {
  const stream = createFeedStream()
  const pub = connection()
  const own = connection()
  stream.open(pub.req, pub.res, { owner: false, feeds })
  stream.open(own.req, own.res, { owner: true, expiresAt: Date.now() + 60_000, feeds })
  assert.deepEqual(pub.res.head, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', Vary: 'Cf-Access-Jwt-Assertion' }
  })
  stream.broadcast({ owner: { viewer: 'owner', n: 2 }, public: { viewer: 'public', n: 2 } })
  assert.deepEqual(pub.res.written, ['event: feed\ndata: {"viewer":"public"}\n\n', 'event: feed\ndata: {"viewer":"public","n":2}\n\n'])
  assert.deepEqual(own.res.written, ['event: feed\ndata: {"viewer":"owner"}\n\n', 'event: feed\ndata: {"viewer":"owner","n":2}\n\n'])
  stream.closeAll()
})

test('a change only the owner feed shows sends the public connections nothing', () => {
  const stream = createFeedStream()
  const pub = connection()
  const own = connection()
  stream.open(pub.req, pub.res, { owner: false, feeds })
  stream.open(own.req, own.res, { owner: true, expiresAt: Date.now() + 60_000, feeds })
  stream.broadcast({ owner: { viewer: 'owner', n: 2 }, public: { viewer: 'public', n: 2 } }, { ownerOnly: true })
  assert.deepEqual(pub.res.written, ['event: feed\ndata: {"viewer":"public"}\n\n'])
  assert.deepEqual(own.res.written, ['event: feed\ndata: {"viewer":"owner"}\n\n', 'event: feed\ndata: {"viewer":"owner","n":2}\n\n'])
  stream.closeAll()
})

test('pings every 25 s keep a quiet connection open, and stop with the last viewer', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = createFeedStream()
  const c = connection()
  stream.open(c.req, c.res, { owner: false, feeds: null })
  t.mock.timers.tick(24_999)
  assert.deepEqual(c.res.written, [])
  t.mock.timers.tick(1)
  assert.deepEqual(c.res.written, [': ping\n\n'])
  c.req.emit('close')
  assert.equal(stream.size(), 0)
  t.mock.timers.tick(50_000)
  assert.deepEqual(c.res.written, [': ping\n\n'])
})

test('an owner connection closes when its Access token expires', () => {
  let clock = 1000
  const stream = createFeedStream({ now: () => clock })
  const own = connection()
  stream.open(own.req, own.res, { owner: true, expiresAt: 2000, feeds })
  clock = 2000
  stream.broadcast(feeds)
  assert.equal(own.res.ended, true)
  assert.equal(own.res.written.length, 1)
  assert.equal(stream.size(), 0)
})
