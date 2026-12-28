import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { createServer, get } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler, createUpdateTimer } from '../src/server.js'
import { createCollector } from '../src/collector.js'
import { createUsageStore } from '../src/usage.js'
import { createEventStore } from '../src/events.js'
import { createFeedStream } from '../src/stream.js'
import { createVmUpdateStore, parseVmUpdate } from '../src/vmupdate.js'
import { loadConfig } from '../src/config.js'
import { NOW, ago, keysDeep, repoResult, testConfig, vmUpdateBody } from './helpers.js'

const silent = { warn() {}, error() {}, log() {} }
// Made fresh for each run, so no secret-looking value lives in the repo.
const webhookKey = randomBytes(16).toString('hex')

// `claims` are those of the token 'good'; `tokens` gives more tokens by name.
async function setup({ claims = null, tokens = {}, feeds = true, config = testConfig({ githubWebhookSecret: webhookKey }) } = {}) {
  const usage = createUsageStore(await mkdtemp(join(tmpdir(), 'srv-')))
  const events = createEventStore()
  const vmUpdate = createVmUpdateStore()
  const stream = createFeedStream()
  const collector = createCollector({ config, gh: { get: async () => { throw new Error('offline') } }, usage, events, vmUpdate, onFeeds: stream.broadcast, fetchImpl: async () => ({ ok: false }), log: silent })
  if (feeds) collector.rebuild()
  const verifyAccessJwt = async (jwt) => (jwt === 'good' ? claims : (tokens[jwt] ?? null))
  const server = createServer(createHandler({ config, collector, usage, events, vmUpdate, stream, verifyAccessJwt }))
  await new Promise((r) => server.listen(0, r))
  const base = `http://127.0.0.1:${server.address().port}/api/agent-desk/`
  const close = () => {
    stream.closeAll()
    server.close()
  }
  return { server, close, base, usage, vmUpdate, collector }
}

// Opens the event stream; `next()` resolves with the data of the next
// `event: feed` message.
function openStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = get(url, { headers }, (res) => {
      const messages = []
      const waiting = []
      let buffer = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        let end
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const data = block.split('\n').find((l) => l.startsWith('data: '))
          if (!block.startsWith('event: feed') || !data) continue
          const raw = data.slice('data: '.length)
          if (waiting.length) waiting.shift()(raw)
          else messages.push(raw)
        }
      })
      const next = () => (messages.length ? Promise.resolve(messages.shift()) : new Promise((r) => waiting.push(r)))
      resolve({ res, next, close: () => req.destroy() })
    })
    req.on('error', reject)
  })
}

const postEvent = (base, event, jwt) =>
  fetch(`${base}ingest/events`, { method: 'POST', body: JSON.stringify(event), headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })

const signature = (body, key = webhookKey) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`
const postWebhook = (base, body, headers) => fetch(`${base}github`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...headers } })

test('public feed for anyone, full feed only with a valid owner token', async (t) => {
  const { server, base } = await setup({ claims: { email: 'seb@example.com' } })
  t.after(() => server.close())
  const anon = await fetch(`${base}feed.json`)
  assert.equal(anon.status, 200)
  assert.equal((await anon.json()).viewer, 'public')
  assert.equal(anon.headers.get('cache-control'), 'no-store')
  assert.equal(anon.headers.get('vary'), 'Cf-Access-Jwt-Assertion')

  const fake = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'forged' } })
  assert.equal((await fake.json()).viewer, 'public')

  const owner = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'good' } })
  assert.equal((await owner.json()).viewer, 'owner')
})

test('someone else signed in through Access still gets the public feed', async (t) => {
  const { server, base } = await setup({ claims: { email: 'friend@example.com' } })
  t.after(() => server.close())
  const res = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'good' } })
  assert.equal((await res.json()).viewer, 'public')
})

test('503 before the first collection', async (t) => {
  const { server, base } = await setup({ feeds: false })
  t.after(() => server.close())
  assert.equal((await fetch(`${base}feed.json`)).status, 503)
  assert.equal((await fetch(`${base}healthz`)).status, 503)
})

test('ingest only for the exporter, and only good reports', async (t) => {
  const { server, base, usage } = await setup({ claims: { common_name: 'client-1.access' } })
  t.after(() => server.close())
  const report = {
    version: 1,
    sentAt: new Date().toISOString(),
    days: [{ date: '2026-12-16', tokens: 5, sessions: 1 }],
    repos: [],
    sessions24h: 1,
    assistant: { active: false, lastActivityAt: null },
    reviewer: { active: false, lastActivityAt: null }
  }
  const post = (body, jwt) => fetch(`${base}ingest`, { method: 'POST', body, headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })

  assert.equal((await post(JSON.stringify(report))).status, 403)
  assert.equal((await post(JSON.stringify(report), 'forged')).status, 403)
  assert.equal((await post('nonsense', 'good')).status, 400)
  const ok = await post(JSON.stringify(report), 'good')
  assert.equal(ok.status, 202)
  assert.equal(usage.get().days[0].tokens, 5)
})

test('the owner cannot post usage, and other paths are 404', async (t) => {
  const { server, base } = await setup({ claims: { email: 'seb@example.com' } })
  t.after(() => server.close())
  assert.equal((await fetch(`${base}ingest`, { method: 'POST', body: '{}', headers: { 'Cf-Access-Jwt-Assertion': 'good' } })).status, 403)
  assert.equal((await fetch(`${base}nope`)).status, 404)
  assert.equal((await fetch(`${base.replace('/api/agent-desk/', '/')}`)).status, 404)
  assert.equal((await fetch(`${base}feed.json`, { method: 'DELETE' })).status, 404)
  const health = await fetch(`${base}healthz`)
  assert.equal(health.status, 200)
})

test('a broken verifier gives a 500, not a crash', async (t) => {
  const config = testConfig()
  const usage = createUsageStore(await mkdtemp(join(tmpdir(), 'srv-')))
  const collector = createCollector({ config, gh: { get: async () => ({}) }, usage, events: createEventStore(), log: silent })
  collector.rebuild()
  const handler = createHandler({ config, collector, usage, events: createEventStore(), stream: createFeedStream(), verifyAccessJwt: async () => { throw new Error('certs down') } })
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, r))
  t.after(() => server.close())
  const origError = console.error
  console.error = () => {}
  t.after(() => { console.error = origError })
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/agent-desk/feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'x' } })
  assert.equal(res.status, 500)
})

test('config reads lists and tokens from the environment', () => {
  const c = loadConfig({
    REPOS: 'a/b, c/d ,',
    GITHUB_TOKENS: 'SebastiaanvanOorschot:github_pat_1,vanoorschot-dev:github_pat_2',
    ACCESS_OWNER_EMAIL: 'Seb@Example.com',
    POLL_SECONDS: '60'
  })
  assert.deepEqual(c.repos, ['a/b', 'c/d'])
  assert.equal(c.githubTokens.sebastiaanvanoorschot, 'github_pat_1')
  assert.equal(c.githubTokens['vanoorschot-dev'], 'github_pat_2')
  assert.equal(c.access.ownerEmail, 'seb@example.com')
  assert.equal(c.pollSeconds, 60)
  assert.equal(c.githubWebhookSecret, '')
  assert.equal(loadConfig({}).pollSeconds, 600)
  assert.equal(loadConfig({ GITHUB_WEBHOOK_SECRET: webhookKey }).githubWebhookSecret, webhookKey)
  assert.equal(c.port, 8080)
  assert.deepEqual(c.paEmails, ['noreply@anthropic.com'])
})

test('the board and the install label: defaults, another board, no board, a bad one', () => {
  assert.deepEqual(loadConfig({}).board, { org: 'vanoorschot-dev', number: 1 })
  assert.equal(loadConfig({}).installLabel, 'needs-install')
  assert.deepEqual(loadConfig({ BOARD: 'example-org/12' }).board, { org: 'example-org', number: 12 })
  assert.equal(loadConfig({ BOARD: '' }).board, null)
  assert.throws(() => loadConfig({ BOARD: 'example-org' }), /BOARD example-org is not org\/number/)
  assert.throws(() => loadConfig({ BOARD: 'example-org/x1' }), /is not org\/number/)
})

test('default branches and the repos with the review gate: defaults, others, a bad one', () => {
  assert.deepEqual(loadConfig({}).defaultBranches, { 'vanoorschot-dev/webserver': 'main' })
  assert.deepEqual(loadConfig({}).gateRepos, ['vanoorschot-dev/assistant'])
  assert.deepEqual(loadConfig({ DEFAULT_BRANCHES: 'Example-Org/A:trunk, example-org/b:main' }).defaultBranches, { 'example-org/a': 'trunk', 'example-org/b': 'main' })
  assert.deepEqual(loadConfig({ DEFAULT_BRANCHES: '' }).defaultBranches, {})
  assert.deepEqual(loadConfig({ GATE_REPOS: 'example-org/a,example-org/b' }).gateRepos, ['example-org/a', 'example-org/b'])
  assert.deepEqual(loadConfig({ GATE_REPOS: '' }).gateRepos, [])
  assert.throws(() => loadConfig({ DEFAULT_BRANCHES: 'example-org/a' }), /DEFAULT_BRANCHES example-org\/a is not owner\/name:branch/)
  assert.throws(() => loadConfig({ DEFAULT_BRANCHES: 'example-org/a:' }), /is not owner\/name:branch/)
})

test('the PA status repo defaults to agent-desk', () => {
  assert.equal(loadConfig({}).paStatusRepo, 'vanoorschot-dev/agent-desk')
  assert.equal(loadConfig({ PA_STATUS_REPO: 'example-org/desk' }).paStatusRepo, 'example-org/desk')
})

test('the update timer turns the PA idle 20 minutes after its last active time, without any event', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const pushed = []
  let updates = null
  const onFeeds = (feeds) => {
    pushed.push(feeds.public)
    updates.schedule()
  }
  const collector = createCollector({ config: testConfig(), gh: { get: async () => { throw new Error('offline') } }, usage: { get: () => null }, events: createEventStore(), onFeeds, log: silent })
  updates = createUpdateTimer(collector)
  t.after(updates.stop)
  const desk = repoResult({ fullName: 'vanoorschot-dev/agent-desk', private: false, paStatus: { numbers: [40], lastActiveAt: ago(5) } })
  collector.state.snapshot = { repos: [desk], known: [] }
  collector.rebuild()
  const paState = () => pushed.at(-1).map.agents.find((a) => a.id === 'pa').state
  assert.equal(paState(), 'working')
  // the 20 minutes end 15 minutes from now; the timer waits one second more
  t.mock.timers.tick(15 * 60_000)
  assert.equal(pushed.length, 1)
  t.mock.timers.tick(1000)
  assert.equal(pushed.length, 2)
  assert.equal(paState(), 'idle')
  // nothing changes by itself any more
  assert.equal(collector.nextUpdateAt(), null)
})

test('a PA time weeks ahead waits the longest delay setTimeout takes, without rebuilding at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  let rebuilds = 0
  let updates = null
  const onFeeds = () => {
    rebuilds++
    updates.schedule()
  }
  const collector = createCollector({ config: testConfig(), gh: { get: async () => { throw new Error('offline') } }, usage: { get: () => null }, events: createEventStore(), onFeeds, log: silent })
  updates = createUpdateTimer(collector)
  t.after(updates.stop)
  const ahead = new Date(NOW + 30 * 24 * 60 * 60_000).toISOString()
  const desk = repoResult({ fullName: 'vanoorschot-dev/agent-desk', private: false, paStatus: { numbers: [40], lastActiveAt: ahead } })
  collector.state.snapshot = { repos: [desk], known: [] }
  collector.rebuild()
  t.mock.timers.tick(1000)
  assert.equal(rebuilds, 1)
  // one rebuild at the longest delay, which waits again for the rest
  t.mock.timers.tick(2 ** 31 - 1 - 1000)
  assert.equal(rebuilds, 2)
  t.mock.timers.tick(1000)
  assert.equal(rebuilds, 2)
})

test('the time zone for clock times defaults to Amsterdam; an unknown one stops the start', () => {
  assert.equal(loadConfig({}).timeZone, 'Europe/Amsterdam')
  assert.equal(loadConfig({ TIME_ZONE: 'UTC' }).timeZone, 'UTC')
  assert.throws(() => loadConfig({ TIME_ZONE: 'Mars/Olympus' }), /TIME_ZONE Mars\/Olympus is not a known time zone/)
})

test('the stream sends the feed at once, public or owner decided on the server', async (t) => {
  const { close, base } = await setup({ claims: { email: 'seb@example.com', exp: Date.now() / 1000 + 3600 } })
  t.after(close)
  const anon = await openStream(`${base}stream`)
  assert.equal(anon.res.statusCode, 200)
  assert.equal(anon.res.headers['content-type'], 'text/event-stream')
  assert.equal(anon.res.headers['cache-control'], 'no-cache')
  assert.equal(JSON.parse(await anon.next()).viewer, 'public')

  const forged = await openStream(`${base}stream`, { 'Cf-Access-Jwt-Assertion': 'forged' })
  assert.equal(JSON.parse(await forged.next()).viewer, 'public')

  const owner = await openStream(`${base}stream`, { 'Cf-Access-Jwt-Assertion': 'good' })
  assert.equal(JSON.parse(await owner.next()).viewer, 'owner')
})

test('someone else signed in through Access gets the public stream', async (t) => {
  const { close, base } = await setup({ claims: { email: 'friend@example.com', exp: Date.now() / 1000 + 3600 } })
  t.after(close)
  const res = await openStream(`${base}stream`, { 'Cf-Access-Jwt-Assertion': 'good' })
  assert.equal(JSON.parse(await res.next()).viewer, 'public')
})

test('the stream waits for the first collection instead of failing', async (t) => {
  const { close, base, collector } = await setup({ feeds: false })
  t.after(close)
  const anon = await openStream(`${base}stream`)
  assert.equal(anon.res.statusCode, 200)
  collector.rebuild()
  assert.equal(JSON.parse(await anon.next()).viewer, 'public')
})

test('after a usage report, the public feed and stream still have no usage; the owner feed has it', async (t) => {
  const { close, base, collector } = await setup({ claims: { common_name: 'client-1.access' } })
  t.after(close)
  const pub = await openStream(`${base}stream`)
  await pub.next()

  const report = {
    version: 1,
    sentAt: new Date().toISOString(),
    days: [{ date: '2026-12-16', tokens: 98765, sessions: 4 }],
    repos: [],
    sessions24h: 4,
    assistant: { active: false, lastActivityAt: null },
    reviewer: { active: false, lastActivityAt: null }
  }
  const sent = await fetch(`${base}ingest`, { method: 'POST', body: JSON.stringify(report), headers: { 'Cf-Access-Jwt-Assertion': 'good' } })
  assert.equal(sent.status, 202)
  const pushed = await pub.next()
  const served = await (await fetch(`${base}feed.json`)).text()
  for (const raw of [pushed, served]) {
    const feed = JSON.parse(raw)
    assert.equal(feed.viewer, 'public')
    assert.equal(keysDeep(feed).includes('usage'), false)
    assert.doesNotMatch(raw, /98765/)
    assert.equal(feed.map.pillar.sessions, 4)
  }
  assert.equal(collector.state.feeds.owner.usage.days[0].tokens, 98765)
})

test('an agent event is pushed, and the public stream never names a private repo', async (t) => {
  const { close, base, collector } = await setup({ claims: { common_name: 'client-1.access' } })
  t.after(close)
  collector.state.snapshot = { repos: [repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true })], thread: null }
  collector.rebuild()
  const pub = await openStream(`${base}stream`)
  await pub.next()

  const event = { kind: 'subagent_start', session: 'abc', agentType: 'worker', repo: 'vanoorschot-dev/link-pilot', at: new Date().toISOString(), data: { prompt: 'never kept' } }
  assert.equal((await postEvent(base, event, 'good')).status, 202)
  const raw = await pub.next()
  const feed = JSON.parse(raw)
  assert.equal(feed.map.agents.find((a) => a.id === 'worker').state, 'working')
  assert.equal(feed.recent[0].text, 'started working in a private repo')
  assert.doesNotMatch(raw, /link-pilot|never kept/)
  assert.match(JSON.stringify(collector.state.feeds.owner.recent), /link-pilot/)
})

test('agent events only with the service token, and only good ones', async (t) => {
  const { close, base } = await setup({ claims: { common_name: 'client-1.access' } })
  t.after(close)
  const event = { kind: 'session_start', session: 'abc', agentType: null, repo: null, at: new Date().toISOString(), data: {} }
  assert.equal((await postEvent(base, event)).status, 403)
  assert.equal((await postEvent(base, event, 'forged')).status, 403)
  assert.equal((await postEvent(base, { ...event, kind: 'prompt' }, 'good')).status, 400)
  assert.equal((await postEvent(base, event, 'good')).status, 202)
})

test('the owner cannot post agent events', async (t) => {
  const { close, base } = await setup({ claims: { email: 'seb@example.com' } })
  t.after(close)
  const event = { kind: 'session_start', session: 'abc', at: new Date().toISOString() }
  assert.equal((await postEvent(base, event, 'good')).status, 403)
})

const issueDelivery = JSON.stringify({ action: 'opened', repository: { full_name: 'SebastiaanvanOorschot/HobbyHub' } })

async function setupWebhook(t, options) {
  const ctx = await setup(options)
  t.after(ctx.close)
  ctx.refreshed = []
  ctx.withSteps = []
  ctx.collector.refreshRepo = async (name, now, options) => {
    ctx.refreshed.push(name)
    ctx.withSteps.push(options?.withSteps)
  }
  return ctx
}

test('the webhook refuses unsigned and wrongly signed deliveries', async (t) => {
  const { base, refreshed } = await setupWebhook(t)
  const event = { 'X-GitHub-Event': 'issues' }
  const otherKey = randomBytes(16).toString('hex')
  assert.equal((await postWebhook(base, issueDelivery, event)).status, 401)
  assert.equal((await postWebhook(base, issueDelivery, { ...event, 'X-Hub-Signature-256': signature(issueDelivery, otherKey) })).status, 401)
  assert.equal((await postWebhook(base, issueDelivery, { ...event, 'X-Hub-Signature-256': signature(`${issueDelivery} `) })).status, 401)
  assert.equal((await postWebhook(base, issueDelivery, { ...event, 'X-Hub-Signature-256': 'sha256=abc' })).status, 401)
  assert.equal((await postWebhook(base, issueDelivery, { ...event, 'X-Hub-Signature-256': signature(issueDelivery).slice('sha256='.length) })).status, 401)
  assert.deepEqual(refreshed, [])
})

test('a signed delivery refreshes only that repo', async (t) => {
  const { base, refreshed } = await setupWebhook(t)
  const res = await postWebhook(base, issueDelivery, { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signature(issueDelivery) })
  assert.equal(res.status, 202)
  assert.deepEqual(refreshed, ['SebastiaanvanOorschot/HobbyHub'])

  // GitHub's ping when the webhook is made, and events we don't use: accepted, nothing read.
  for (const name of ['ping', 'star']) {
    assert.equal((await postWebhook(base, issueDelivery, { 'X-GitHub-Event': name, 'X-Hub-Signature-256': signature(issueDelivery) })).status, 202)
  }
  assert.deepEqual(refreshed, ['SebastiaanvanOorschot/HobbyHub'])
})

test('only a pull request delivery also reads the repos whose current step is in it', async (t) => {
  const { base, refreshed, withSteps } = await setupWebhook(t)
  for (const name of ['pull_request', 'issues', 'issue_comment', 'pull_request_review', 'workflow_run']) {
    assert.equal((await postWebhook(base, issueDelivery, { 'X-GitHub-Event': name, 'X-Hub-Signature-256': signature(issueDelivery) })).status, 202)
  }
  assert.equal(refreshed.length, 5)
  assert.deepEqual(withSteps, [true, false, false, false, false])
})

test('only a pull request opened, reopened or closed also reads the linked repos', async (t) => {
  const { base, refreshed, withSteps } = await setupWebhook(t)
  const actions = ['synchronize', 'closed', 'edited', 'reopened', 'labeled', 'opened', undefined]
  for (const action of actions) {
    const delivery = JSON.stringify({ action, repository: { full_name: 'SebastiaanvanOorschot/HobbyHub' } })
    assert.equal((await postWebhook(base, delivery, { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signature(delivery) })).status, 202)
  }
  // every one re-reads its own repo; only a step-moving action reads more
  assert.deepEqual(refreshed, actions.map(() => 'SebastiaanvanOorschot/HobbyHub'))
  assert.deepEqual(withSteps, [false, true, false, true, false, true, false])
})

test('without a webhook secret in the settings every delivery is refused', async (t) => {
  const { base, refreshed } = await setupWebhook(t, { config: testConfig() })
  const res = await postWebhook(base, issueDelivery, { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': signature(issueDelivery, '') })
  assert.equal(res.status, 503)
  assert.deepEqual(refreshed, [])
})

// --- the VM 100 update state -------------------------------------------------

const UPDATER_ID = 'updater-1.access'
const withUpdater = (vmUpdateClientId = UPDATER_ID) => testConfig({ access: { ...testConfig().access, vmUpdateClientId } })
const TOKENS = {
  exporter: { common_name: 'client-1.access' },
  updater: { common_name: UPDATER_ID },
  owner: { email: 'seb@example.com', exp: Date.now() / 1000 + 3600 }
}
// A good state, checked just now by the real clock (the server uses it).
const freshUpdate = (over = {}) => vmUpdateBody({ checkedAt: new Date().toISOString(), sentAt: new Date().toISOString(), ...over })
const post = (base, route, body, jwt) =>
  fetch(`${base}${route}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })

test("the update state only with the updater's own token; that token only for the update state", async (t) => {
  const { close, base, vmUpdate } = await setup({ tokens: TOKENS, config: withUpdater() })
  t.after(close)
  for (const jwt of [undefined, 'forged', 'exporter', 'owner']) assert.equal((await post(base, 'ingest/vm-update', freshUpdate(), jwt)).status, 403, jwt)
  assert.equal(vmUpdate.view().state, 'unknown')
  assert.equal((await post(base, 'ingest/vm-update', freshUpdate(), 'updater')).status, 202)
  assert.equal(vmUpdate.view().state, 'waiting')

  // the updater's token is refused on the exporter's routes
  const event = { kind: 'session_start', session: 'abc', agentType: null, repo: null, at: new Date().toISOString(), data: {} }
  assert.equal((await post(base, 'ingest/events', event, 'updater')).status, 403)
  assert.equal((await post(base, 'ingest', '{}', 'updater')).status, 403)
  // and the exporter's shared token can't set the state as an event either
  assert.equal((await post(base, 'ingest/events', { ...event, kind: 'vm_update', data: freshUpdate({ state: 'installed' }) }, 'exporter')).status, 400)
  assert.equal(vmUpdate.view().state, 'waiting')
})

test('without the updater setting nobody can send the update state, also not the exporter', async (t) => {
  for (const config of [testConfig(), withUpdater('')]) {
    const { close, base, vmUpdate } = await setup({ tokens: { ...TOKENS, blank: { common_name: '' } }, config })
    t.after(close)
    for (const jwt of ['updater', 'exporter', 'blank']) assert.equal((await post(base, 'ingest/vm-update', freshUpdate(), jwt)).status, 403, jwt)
    assert.equal(vmUpdate.view().state, 'unknown')
  }
})

test('a bad update state gets 400 and changes nothing', async (t) => {
  const { close, base, vmUpdate } = await setup({ tokens: TOKENS, config: withUpdater() })
  t.after(close)
  const bad = [
    { version: 2 },
    { state: 'approved' },
    { mode: 'force' },
    { requestCommit: 'abc' },
    { installedCommit: 'B'.repeat(40) },
    { reason: 'expired' },
    { checkedAt: '2026-12-16T12:00:00' },
    { sentAt: null }
  ]
  for (const over of bad) assert.equal((await post(base, 'ingest/vm-update', freshUpdate(over), 'updater')).status, 400, JSON.stringify(over))
  assert.equal((await post(base, 'ingest/vm-update', 'nonsense', 'updater')).status, 400)
  assert.equal((await post(base, 'ingest/vm-update', { ...freshUpdate(), padding: 'x'.repeat(2048) }, 'updater')).status, 400)
  assert.equal(vmUpdate.view().state, 'unknown')
})

test('the update state reaches only the owner: the public feed and stream get nothing of it', async (t) => {
  const { close, base, collector } = await setup({ tokens: TOKENS, config: withUpdater() })
  t.after(close)
  const pub = await openStream(`${base}stream`)
  const own = await openStream(`${base}stream`, { 'Cf-Access-Jwt-Assertion': 'owner' })
  await pub.next()
  assert.equal(JSON.parse(await own.next()).vmUpdate.state, 'unknown')

  assert.equal((await post(base, 'ingest/vm-update', freshUpdate(), 'updater')).status, 202)
  const owner = JSON.parse(await own.next())
  assert.equal(owner.vmUpdate.state, 'waiting')
  assert.equal(owner.vmUpdate.requestShort, 'aaaaaaa')

  // The public stream got no push at all, so it can't tell the updater
  // reported: the first feed it gets after the update state is the one of
  // this event (a stream keeps its order). That feed, and the public
  // feed.json, have nothing of the update state.
  assert.equal((await post(base, 'ingest/events', { kind: 'stop', session: 'abc', at: new Date().toISOString() }, 'exporter')).status, 202)
  const pushed = await pub.next()
  assert.equal(JSON.parse(pushed).recent[0].text, 'finished a turn')
  const served = await (await fetch(`${base}feed.json`)).text()
  for (const raw of [pushed, served]) {
    assert.equal(JSON.parse(raw).viewer, 'public')
    assert.equal(keysDeep(JSON.parse(raw)).includes('vmUpdate'), false)
    assert.doesNotMatch(raw, /VM 100|passkey|aaaaaaa|bbbbbbb/)
  }
  assert.equal(collector.state.feeds.owner.vmUpdate.state, 'waiting')
})

test('the updater setting must be its own token, never the exporter\'s', () => {
  assert.equal(loadConfig({}).access.vmUpdateClientId, '')
  assert.equal(loadConfig({ ACCESS_SERVICE_CLIENT_ID: 'client-1.access', VM_UPDATE_SERVICE_CLIENT_ID: UPDATER_ID }).access.vmUpdateClientId, UPDATER_ID)
  assert.throws(() => loadConfig({ ACCESS_SERVICE_CLIENT_ID: 'client-1.access', VM_UPDATE_SERVICE_CLIENT_ID: 'client-1.access' }), /VM_UPDATE_SERVICE_CLIENT_ID must be its own service token/)
})

test('an update state that gets too old turns unknown in the owner feed by itself; the public feed is not pushed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const pushed = []
  let updates = null
  const onFeeds = (feeds, options) => {
    pushed.push({ owner: feeds.owner, ownerOnly: Boolean(options?.ownerOnly) })
    updates.schedule()
  }
  const vmUpdate = createVmUpdateStore()
  vmUpdate.save(parseVmUpdate(JSON.stringify(vmUpdateBody({ state: 'installed', checkedAt: ago(1) }))))
  const collector = createCollector({ config: testConfig(), gh: { get: async () => { throw new Error('offline') } }, usage: { get: () => null }, events: createEventStore(), vmUpdate, onFeeds, log: silent })
  updates = createUpdateTimer(collector)
  t.after(updates.stop)
  collector.rebuild()
  assert.equal(pushed.at(-1).owner.vmUpdate.state, 'installed')
  // believed until 5 minutes after it was checked; the timer waits one second more
  t.mock.timers.tick(4 * 60_000)
  assert.equal(pushed.length, 1)
  t.mock.timers.tick(1000)
  assert.equal(pushed.length, 2)
  assert.deepEqual([pushed[1].owner.vmUpdate.state, pushed[1].ownerOnly], ['unknown', true])
  assert.equal(collector.nextOwnerUpdateAt(), null)
})
