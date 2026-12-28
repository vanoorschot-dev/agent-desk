import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCollector } from '../src/collector.js'
import { createEventStore } from '../src/events.js'
import { assertNoPrivateNames } from '../src/feed.js'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpdaterDoneStore } from '../src/updaterdone.js'
import { createVmUpdateStore, parseVmUpdate } from '../src/vmupdate.js'
import { NOW, ago, keysDeep, repoResult, testConfig, usageReport, vmUpdateBody } from './helpers.js'

const silent = { warn() {}, error() {}, log() {} }
const usage = { get: () => null }

// A tiny fake GitHub for two repos; `fail` makes one repo's calls fail.
function fakeGh(state) {
  const gh = {
    getNewest: (path) => gh.get(path),
    getAll: (path) => gh.get(path),
    get: async (path) => {
      state.calls?.push(path)
      if (state.fail && path.includes(state.fail)) throw new Error('boom')
      const isPriv = path.includes('vanoorschot-dev')
      if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return { private: isPriv }
      if (path.includes('/events')) return []
      if (path.includes('/pulls?')) return isPriv ? [{ number: 8, state: 'closed', merged_at: ago(30), created_at: ago(90), title: 'Merged thing', html_url: 'u', user: { login: 'vanoorschot-assistant' }, head: { sha: 's' } }] : []
      if (path.includes('/reviews')) return []
      if (path.includes('/comments')) return []
      if (path.includes('/issues?')) return []
      if (path.includes('/commits')) return []
      if (path.includes('/actions/runs')) return { workflow_runs: [] }
      throw new Error(`unexpected ${path}`)
    }
  }
  return gh
}

test('collects, builds both feeds and the story of the last merge', async () => {
  const gh = fakeGh({})
  const c = createCollector({ config: testConfig(), gh, usage, events: createEventStore(), fetchImpl: async () => ({ ok: false }), log: silent })
  await c.run(NOW)
  assert.equal(c.state.feeds.owner.stats.prsMerged7d, 1)
  assert.equal(c.state.feeds.owner.thread.title, 'link-pilot#8 · Merged thing')
  assert.equal(c.state.feeds.public.thread.title, 'task in a private repo · content hidden')
  assert.equal(c.state.lastError, null)
})

test('a repo that fails keeps its last good data', async () => {
  const s = {}
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  s.fail = 'link-pilot'
  await c.run(NOW)
  assert.equal(c.state.feeds.owner.stats.prsMerged7d, 1)
})

// A usage report is checked when it comes in, not per item in the feed: if
// it ever named a private repo, only the last check before serving stops it.
// Its sessions count is the part the public feed shows (in the flow).
const leakyUsage = () => usageReport({ sessions24h: 'link-pilot' })

test('keeps the previous public feed when the new one would leak', async () => {
  const report = { value: null }
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage: { get: () => report.value }, events: createEventStore(), log: silent })
  await c.run(NOW)
  const safe = c.state.feeds.public
  report.value = leakyUsage()
  c.rebuild(NOW)
  assert.equal(c.state.feeds.public, safe)
  assert.match(c.state.lastError, /private repo/)
})

test('one public line that would name a private repo is left out, logged once; the rest is served', async () => {
  const log = logLines()
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage, events: createEventStore(), log })
  await c.run(NOW)
  // Pretend a private repo name ended up in a public line.
  const leaky = { id: 'e1', at: ago(1), role: 'assistant', who: 'assistant', text: 'pushed to link-pilot/x', publicText: 'pushed to link-pilot', publicPlain: 'pushed to link-pilot', repo: 'vanoorschot-dev/link-pilot', private: true }
  // a second line in the same second is told apart by its event id
  const twin = { ...leaky, id: 'e3', text: 'pushed to link-pilot/y' }
  const fine = { at: ago(2), role: 'me', who: 'Sebastiaan', text: 'closed HobbyHub#5', publicText: 'closed HobbyHub#5', publicPlain: 'closed HobbyHub#5', repo: 'SebastiaanvanOorschot/HobbyHub', private: false }
  c.state.snapshot.repos[1].activity.push(leaky, twin)
  c.state.snapshot.repos[0].activity.push(fine)
  c.rebuild(NOW)
  c.rebuild(NOW)
  const pub = c.state.feeds.public
  assert.equal(c.state.lastError, null)
  assert.deepEqual(pub.activity.map((a) => a.text), ['closed HobbyHub#5'])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.deepEqual(c.state.feeds.owner.activity.map((a) => a.text), ['pushed to link-pilot/x', 'pushed to link-pilot/y', 'closed HobbyHub#5'])
  assert.deepEqual(log.lines, [
    'agent-desk: public feed: activity vanoorschot-dev/link-pilot event e1 names a private repo; left out',
    'agent-desk: public feed: activity vanoorschot-dev/link-pilot event e3 names a private repo; left out'
  ])
})

test('a webhook refresh reads only that repo and hands the feeds on', async () => {
  const s = {}
  const pushed = []
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), onFeeds: (f) => pushed.push(f), log: silent })
  await c.run(NOW)
  s.calls = []
  assert.equal(await c.refreshRepo('sebastiaanvanoorschot/hobbyhub', NOW), true)
  assert.ok(s.calls.length > 0)
  assert.ok(s.calls.every((p) => p.includes('/SebastiaanvanOorschot/HobbyHub')))
  assert.equal(pushed.length, 2)
  assert.equal(pushed[1], c.state.feeds)
})

test('a webhook refresh for a repo we do not watch reads nothing', async () => {
  const s = {}
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  s.calls = []
  assert.equal(await c.refreshRepo('someone/else', NOW), false)
  assert.deepEqual(s.calls, [])
})

// Two public repos: a hand-off on HobbyHub#31 whose step 1 is a pull request
// in agent-desk (`state.merged` says whether it is merged), and step 2 one in
// HobbyHub. With `elsewhere`, step 1 is in a repo the desk doesn't watch.
function stepsGh(state) {
  const step1 = `https://github.com/vanoorschot-dev/${state.elsewhere ? 'unwatched' : 'agent-desk'}/pull/12`
  const handOff = `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security not needed: an example\n\nYour steps:\n1. Merge the desk change: ${step1}\n2. Merge the page change: https://github.com/SebastiaanvanOorschot/HobbyHub/pull/32\n`
  const issue = { number: 31, state: 'open', title: 'Example card', html_url: 'u31', created_at: ago(600), user: { login: 'SebastiaanvanOorschot' } }
  const open = { state: 'open', merged_at: null }
  const gh = {
    getNewest: (path) => gh.get(path),
    getAll: (path) => gh.get(path),
    get: async (path) => {
      state.calls.push(path)
      const [, name, rest] = path.match(/^\/repos\/[^/]+\/([^/?]+)(.*)$/)
      if (rest === '') return { private: false }
      if (rest === '/pulls/12') return state.merged ? { state: 'closed', merged_at: ago(1) } : open
      if (rest === '/pulls/32') return open
      if (rest.startsWith('/issues?state=open&labels=needs-sebastiaan')) return name === 'HobbyHub' ? [issue] : []
      if (rest === '/issues/31/events?per_page=100') return [{ event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(300) }]
      if (rest.startsWith('/issues/31/comments')) return [{ user: { login: 'vanoorschot-assistant' }, created_at: ago(200), html_url: 'c31', body: handOff }]
      if (rest.startsWith('/issues/31/dependencies')) return []
      if (/^\/(events|pulls|issues|commits)\?/.test(rest)) return []
      throw new Error(`unexpected ${path}`)
    }
  }
  return gh
}

const STEPS_REPOS = ['SebastiaanvanOorschot/HobbyHub', 'vanoorschot-dev/agent-desk']

test("after a pull request webhook, a step in another repo's hand-off moves on without a full check", async () => {
  const state = { calls: [], merged: false }
  const c = createCollector({ config: testConfig({ repos: STEPS_REPOS }), gh: stepsGh(state), usage, events: createEventStore(), log: silent })
  const steps = () => c.state.feeds.owner.waiting.filter((w) => w.kind === 'step').map((w) => [w.title, w.url])
  await c.run(NOW)
  assert.deepEqual(steps(), [['Merge the desk change', 'https://github.com/vanoorschot-dev/agent-desk/pull/12']])
  const before = c.state.feeds.public

  // Merged; another event from agent-desk reads only agent-desk, as before.
  state.merged = true
  state.calls = []
  await c.refreshRepo('vanoorschot-dev/agent-desk', NOW)
  assert.ok(state.calls.every((p) => p.startsWith('/repos/vanoorschot-dev/agent-desk')))
  assert.deepEqual(steps(), [['Merge the desk change', 'https://github.com/vanoorschot-dev/agent-desk/pull/12']])

  // Its pull request webhook also reads HobbyHub, whose current step is there.
  await c.refreshRepo('vanoorschot-dev/agent-desk', NOW, { withSteps: true })
  assert.deepEqual(steps(), [['Merge the page change', 'https://github.com/SebastiaanvanOorschot/HobbyHub/pull/32']])

  // The public feed only counts the row, as before: no step text or link.
  const pub = c.state.feeds.public
  assert.equal(c.state.lastError, null)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.equal(pub.stats.waiting, before.stats.waiting)
  assert.deepEqual(pub.waiting, [])
  assert.doesNotMatch(JSON.stringify(pub), /Merge the|pull\/12|pull\/32/)
})

test('a pull request webhook reads only watched repos, whatever a step links to', async () => {
  const state = { calls: [], merged: false, elsewhere: true }
  const c = createCollector({ config: testConfig({ repos: STEPS_REPOS }), gh: stepsGh(state), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  state.calls = []
  // the repo the step names isn't watched: nothing is read
  assert.equal(await c.refreshRepo('vanoorschot-dev/unwatched', NOW, { withSteps: true }), false)
  assert.deepEqual(state.calls, [])
  // a watched repo no step is in: only that repo
  await c.refreshRepo('vanoorschot-dev/agent-desk', NOW, { withSteps: true })
  assert.ok(state.calls.length > 0)
  assert.ok(state.calls.every((p) => p.startsWith('/repos/vanoorschot-dev/agent-desk')))
})

test('the next update by itself: the sooner of a role going stale and the PA going idle', async () => {
  const events = createEventStore()
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage, events, log: silent })
  await c.run(NOW)
  assert.equal(c.nextUpdateAt(NOW), null)
  const desk = repoResult({ fullName: 'vanoorschot-dev/agent-desk', private: false, paStatus: { numbers: [40], lastActiveAt: ago(5) } })
  c.state.snapshot.repos.push(desk)
  assert.equal(c.nextUpdateAt(NOW), NOW + 15 * 60_000)
  // the doorbell rang 10 minutes ago: the Secretary goes stale in 10 minutes, sooner
  events.apply({ kind: 'doorbell_rang', session: null, agentType: null, repo: null, at: ago(10), data: {} })
  assert.equal(c.nextUpdateAt(NOW), NOW + 10 * 60_000)
})

// A log that keeps its lines.
function logLines() {
  const lines = []
  return { lines, warn: (m) => lines.push(m), error: (m) => lines.push(m), log() {} }
}

test('a leak on the first round: the owner feed and the starting public feed', () => {
  const log = logLines()
  const pushed = []
  const report = { value: leakyUsage() }
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage: { get: () => report.value }, events: createEventStore(), onFeeds: (f) => pushed.push(f), log })
  const line = { at: ago(1), role: 'assistant', who: 'assistant', text: 'pushed to link-pilot/x', publicText: 'pushed 1 commit · private repo', publicPlain: 'pushed 1 commit · private repo', private: true }
  c.state.snapshot = { repos: [repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true, activity: [line] })], thread: null }
  c.rebuild(NOW)
  assert.equal(c.state.feeds.owner.viewer, 'owner')
  assert.equal(c.state.feeds.owner.activity[0].text, 'pushed to link-pilot/x')
  const pub = c.state.feeds.public
  assert.equal(pub.viewer, 'public')
  assert.equal(pub.status.text, 'the desk is starting')
  assert.equal(pub.latest.text, 'the desk is starting')
  assert.deepEqual(pub.activity, [])
  assert.deepEqual(pub.map.groups.map((g) => g.repos), [[], []])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.deepEqual(log.lines, ['agent-desk: public feed would show a private repo; serving the starting public feed'])
  assert.equal(pushed.at(-1), c.state.feeds)

  // The next clean round replaces the starting feed.
  report.value = null
  c.rebuild(NOW)
  assert.equal(c.state.feeds.public.status.text, 'idle')
  assert.equal(c.state.lastError, null)
})

// A fake GitHub like the live one: three private repos with items waiting on
// Sebastiaan, his answer queued, the bot's hand-off and team pull requests,
// and a public repo whose newest merged pull request names a private repo.
const BOT = 'vanoorschot-assistant'
const ME = 'SebastiaanvanOorschot'
const LIVE_REPOS = ['vanoorschot-dev/assistant', 'vanoorschot-dev/webserver', 'vanoorschot-dev/link-pilot', 'vanoorschot-dev/agent-desk']
const openLink = (repo, branch, issue) => `https://github.com/vanoorschot-dev/${repo}/compare/master...${BOT}:${repo}:${branch}?quick_pull=1&title=Example+task&body=Closes+%23${issue}`
function liveGh(state = {}) {
  const handOff = (repo, branch, issue) => `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS\n\n**Open the pull request here:**\n${openLink(repo, branch, issue)}`
  const issue = (repo, number, title) => ({ number, state: 'open', title, html_url: `https://github.com/vanoorschot-dev/${repo}/issues/${number}`, created_at: ago(600), user: { login: ME } })
  const pull = (repo, number, title, over) => ({
    number, title, html_url: `https://github.com/vanoorschot-dev/${repo}/pull/${number}`, created_at: ago(200), updated_at: ago(20), user: { login: BOT },
    head: { label: `${BOT}:b${number}`, sha: `h${number}`, repo: { owner: { login: BOT } } }, body: '', ...over
  })
  const data = {
    assistant: {
      issues: [issue('assistant', 901, 'Example task')],
      labelled: [901, 902],
      comments: { 901: [{ user: { login: BOT }, created_at: ago(300), html_url: 'c901', body: handOff('assistant', 'desk', 901) }, { user: { login: ME }, created_at: ago(10), body: 'ok' }] },
      pulls: [pull('assistant', 902, 'Example review gate', { state: 'open', body: 'Closes #903' })],
      events: [{ type: 'PushEvent', payload: { size: 2, ref: 'refs/heads/b902', head: 'h902' }, actor: { login: BOT }, created_at: ago(15) }]
    },
    webserver: {
      issues: [issue('webserver', 911, 'Example route')],
      labelled: [911],
      comments: { 911: [{ user: { login: BOT }, created_at: ago(500), html_url: 'cw', body: handOff('webserver', 'route', 911) }] },
      pulls: [],
      events: []
    },
    'link-pilot': { issues: [issue('link-pilot', 921, 'Example question')], labelled: [921], comments: {}, pulls: [], events: [] },
    'agent-desk': {
      issues: [],
      labelled: [],
      comments: { 8: [{ user: { login: BOT }, created_at: ago(70), body: state.cleanStory ? 'Reviewer: APPROVE' : 'Reviewer: APPROVE, closes vanoorschot-dev/assistant#901' }] },
      pulls: [
        pull('agent-desk', 8, state.cleanStory ? 'Example change' : 'Example change (assistant#901)', { state: 'closed', merged_at: ago(60), merged_by: { login: ME }, body: 'Closes vanoorschot-dev/assistant#901' }),
        pull('agent-desk', 7, 'Example earlier change', { state: 'closed', merged_at: ago(300), merged_by: { login: ME } }),
        pull('agent-desk', 10, 'Example open change', { state: 'open', body: 'Part of vanoorschot-dev/webserver#911' })
      ],
      events: [
        { type: 'PullRequestEvent', payload: { action: 'opened', number: 8 }, actor: { login: BOT }, created_at: ago(120) },
        { type: 'PullRequestEvent', payload: { action: 'merged', number: 8 }, actor: { login: ME }, created_at: ago(60) },
        { type: 'PushEvent', payload: { size: 1, ref: 'refs/heads/webserver-route', head: 'h10' }, actor: { login: BOT }, created_at: ago(30) }
      ]
    },
    // A second public repo, whose pull request names the first. With
    // `strangers`, someone else's open issue names a private repo, and
    // Sebastiaan merged someone else's pull request.
    HobbyHub: {
      issues: state.strangers ? [{ number: 5, state: 'open', title: 'Fix webserver#901', html_url: 'u5', created_at: ago(30), updated_at: ago(5), user: { login: 'stranger' } }] : [],
      labelled: [],
      comments: {},
      pulls: [
        pull('HobbyHub', 3, 'Link the agent-desk page', { state: 'open' }),
        ...(state.strangers ? [pull('HobbyHub', 6, 'A stranger title', { state: 'closed', merged_at: ago(10), merged_by: { login: ME }, user: { login: 'stranger' }, head: { label: 'stranger:x', sha: 'h6', repo: { owner: { login: 'stranger' } } } })] : [])
      ],
      events: [
        { type: 'PullRequestEvent', payload: { action: 'opened', number: 3 }, actor: { login: BOT }, created_at: ago(1) },
        ...(state.strangers ? [{ type: 'PullRequestEvent', payload: { action: 'merged', number: 6 }, actor: { login: ME }, created_at: ago(10) }] : [])
      ]
    }
  }
  const gh = {
    getNewest: (path) => gh.get(path),
    getAll: (path) => gh.get(path),
    get: async (path) => {
      state.calls?.push(path)
      if (state.fail && path.includes(state.fail)) throw new Error('boom')
      if (path.startsWith('/orgs/')) return state.board(path)
      const [, owner, name, rest] = path.match(/^\/repos\/([^/]+)\/([^/?]+)(.*)$/)
      if (/^\/issues\/\d+\/dependencies\/blocked_by/.test(rest)) return []
      const d = data[name]
      const all = [...d.issues, ...d.pulls.map((p) => ({ ...p, pull_request: {} }))]
      if (rest === '') return { private: owner === 'vanoorschot-dev' && name !== 'agent-desk' }
      if (rest.startsWith('/events')) return d.events
      if (rest.startsWith('/pulls?')) return d.pulls
      if (rest.startsWith('/issues?state=open&labels=needs-sebastiaan')) return d.labelled.map((n) => all.find((i) => i.number === n))
      if (rest.startsWith('/issues?state=all&labels=needs-install')) return []
      if (rest.startsWith('/issues?')) return all
      if (/^\/issues\/\d+\/events/.test(rest)) return [{ event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(400) }]
      const comments = rest.match(/^\/issues\/(\d+)\/comments/)
      if (comments) return d.comments[comments[1]] ?? []
      if (/^\/pulls\/\d+\/(reviews|commits)/.test(rest)) return []
      if (rest.startsWith('/commits')) return []
      if (rest.startsWith('/actions/runs')) return { workflow_runs: [] }
      throw new Error(`unexpected ${path}`)
    }
  }
  return gh
}

function liveCollector(gh, log, repos = LIVE_REPOS, board = null) {
  const events = createEventStore()
  events.apply({ kind: 'subagent_start', session: 's1', agentType: 'worker', repo: 'vanoorschot-dev/webserver', at: ago(3), data: {} })
  events.apply({ kind: 'subagent_stop', session: 's1', agentType: 'worker', repo: 'vanoorschot-dev/webserver', at: ago(2), data: {} })
  const config = testConfig({ repos, timeZone: 'Europe/Amsterdam', board, gateRepos: ['vanoorschot-dev/assistant'] })
  return createCollector({ config, gh, usage: { get: () => usageReport() }, events, log })
}

test('from empty, a desk like the live one gives a public feed without private names', async () => {
  const log = logLines()
  const c = liveCollector(liveGh(), log)
  await c.run(NOW)
  const { owner, public: pub } = c.state.feeds
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.equal(c.state.lastError, null)
  assert.notEqual(pub.status.text, 'the desk is starting')
  // The owner sees his next steps and his queued answer; the public only counts.
  // The hand-off's link to open the pull request is the owner's only, as she wrote it.
  assert.deepEqual(owner.waiting.map((w) => [w.kind, w.title.split(' — ')[0]]), [
    ['open', 'Open the pull request for webserver#911'],
    ['answer', 'Answer assistant#902'],
    ['answer', 'Answer link-pilot#921']
  ])
  assert.equal(owner.waiting[0].url, openLink('webserver', 'route', 911))
  assert.doesNotMatch(JSON.stringify(pub), /quick_pull|compare|webserver|link-pilot/)
  // the Secretary's pull requests without a gate are hers, in the owner feed only;
  // agent-desk has no review gate, so its status isn't even read
  assert.deepEqual(owner.fixing.map((f) => f.text), ['fixing PR assistant#902: head commit unknown', 'fixing PR agent-desk#10: no review-gate status yet'])
  assert.deepEqual(pub.fixing, [])
  assert.match(owner.map.agents.find((a) => a.id === 'assistant').status, /^queued: your comment on assistant#901/)
  assert.equal(pub.stats.waiting, 3)
  assert.equal(pub.map.agents.find((a) => a.id === 'assistant').status, 'queued: an answer from Sebastiaan, starts at the next doorbell run')
  assert.deepEqual(pub.recent.map((e) => e.text), ['finished in a private repo', 'started working in a private repo'])
  assert.deepEqual(pub.map.flow, owner.map.flow)
  // Usage numbers are the owner's only; the sessions count in the flow is public.
  assert.equal(keysDeep(pub).includes('usage'), false)
  assert.equal(owner.usage.tokensScope, 'sessions on the agent VM only')
  assert.equal(pub.map.pillar.sessions, owner.map.pillar.sessions)
  // Public lines whose title or branch names a private repo lose them.
  assert.deepEqual(pub.activity.filter((a) => a.text.includes('agent-desk')).map((a) => a.text), [
    'pushed 1 commit to agent-desk',
    'merged agent-desk#8',
    'opened agent-desk#8'
  ])
  assert.equal(owner.activity.find((a) => a.text.startsWith('merged')).text, 'merged agent-desk#8 — Example change (assistant#901)')
})

test('the board gives cards to drag; when it cannot be read, none, logged once', async () => {
  const log = logLines()
  const state = {
    board: (path) => {
      if (state.boardDown) throw new Error('GitHub /orgs/vanoorschot-dev/projectsV2/1/fields answered 403')
      if (path.includes('/fields')) return [{ id: 7, name: 'Status', data_type: 'single_select' }]
      const card = { content_type: 'Issue', archived_at: null, updated_at: ago(30), fields: [{ id: 7, value: { name: { raw: 'Backlog' } } }] }
      return [{ ...card, content: { number: 941, title: 'Example card', html_url: 'u941', state: 'open', repository_url: 'https://api.github.com/repos/vanoorschot-dev/link-pilot' } }]
    }
  }
  const c = liveCollector(liveGh(state), log, LIVE_REPOS, { org: 'vanoorschot-dev', number: 1 })
  const drags = () => c.state.feeds.owner.waiting.filter((w) => w.kind === 'drag').map((w) => [w.title, w.url])
  await c.run(NOW)
  assert.deepEqual(drags(), [['Drag link-pilot#941 to Ready — Example card', 'https://github.com/orgs/vanoorschot-dev/projects/1']])
  assert.doesNotMatch(JSON.stringify(c.state.feeds.public), /941|Example card|projects/)
  assert.equal(c.state.feeds.public.stats.waiting, c.state.feeds.owner.stats.waiting)

  state.boardDown = true
  await c.run(NOW)
  await c.run(NOW)
  assert.deepEqual(drags(), [])
  assert.deepEqual(log.lines.filter((l) => l.includes('board')), ['agent-desk: board: GitHub /orgs/vanoorschot-dev/projectsV2/1/fields answered 403; no cards to drag, and no cards known to be In progress, until it can be read'])

  // Readable again: the cards are back, and a next failure is logged again.
  state.boardDown = false
  await c.run(NOW)
  assert.equal(drags().length, 1)
  state.boardDown = true
  await c.run(NOW)
  assert.equal(log.lines.filter((l) => l.includes('board')).length, 2)
})

test('a story that names a private repo is skipped for the next one, logged once', async () => {
  const log = logLines()
  const c = liveCollector(liveGh(), log)
  await c.run(NOW)
  await c.run(NOW)
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Example earlier change')
  assert.equal(c.state.feeds.owner.thread.title, 'agent-desk#7 · Example earlier change')
  assert.deepEqual(log.lines, ['agent-desk: story vanoorschot-dev/agent-desk#8@' + ago(60) + ' names a private repo; taking the next one'])

  // A story that names no private repo is told as before.
  const clean = liveCollector(liveGh({ cleanStory: true }), logLines())
  await clean.run(NOW)
  assert.equal(clean.state.feeds.public.thread.title, 'agent-desk#8 · Example change')
})

test('a private repo that has not loaded yet counts as private', async () => {
  const log = logLines()
  const state = { fail: 'vanoorschot-dev/assistant' }
  const c = liveCollector(liveGh(state), log)
  await c.run(NOW)
  const first = JSON.stringify(c.state.feeds.public).toLowerCase()
  assert.ok(!first.includes('assistant#') && !first.includes('vanoorschot-dev/assistant'))
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Example earlier change')
  assert.equal(c.state.lastError, null)
  state.fail = null
  await c.run(NOW)
  await c.run(NOW)
  assert.doesNotThrow(() => assertNoPrivateNames(c.state.feeds.public, c.state.snapshot))
  assert.equal(c.state.lastError, null)
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Example earlier change')
  assert.equal(log.lines.filter((l) => l.includes('names a private repo')).length, 1)
})

test('a public repo that fails to load does not stop the public feed', async () => {
  const log = logLines()
  const state = { fail: 'vanoorschot-dev/agent-desk' }
  const c = liveCollector(liveGh(state), log, [...LIVE_REPOS, 'SebastiaanvanOorschot/HobbyHub'])
  for (let round = 0; round < 2; round++) {
    await c.run(NOW)
    assert.equal(c.state.lastError, null)
    assert.notEqual(c.state.feeds.public.status.text, 'the desk is starting')
    // Its name is unknown as public yet: hidden in the other repo's lines.
    assert.equal(c.state.feeds.public.activity[0].text, 'opened HobbyHub#3')
    assert.equal(c.state.feeds.owner.activity[0].text, 'opened HobbyHub#3 — Link the agent-desk page')
  }
  // Once it loads, its name is public again.
  state.fail = null
  await c.run(NOW)
  assert.equal(c.state.feeds.public.activity[0].text, 'opened HobbyHub#3 — Link the agent-desk page')
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Example earlier change')
})

test("someone else's titles stay out of the public feed, which is served", async () => {
  const log = logLines()
  const c = liveCollector(liveGh({ strangers: true }), log, [...LIVE_REPOS, 'SebastiaanvanOorschot/HobbyHub'])
  await c.run(NOW)
  const { owner, public: pub } = c.state.feeds
  assert.equal(c.state.lastError, null)
  assert.notEqual(pub.status.text, 'the desk is starting')
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /webserver|A stranger title/)
  const hobbyHub = (f) => f.map.groups[0].repos.find((r) => r.name === 'HobbyHub').tasks.map((t) => t.text)
  // the stranger's issue is generic; the bot's own title is still shown
  assert.deepEqual(hobbyHub(pub), ['an issue from someone else', 'Link the agent-desk page'])
  assert.deepEqual(hobbyHub(owner), ['Fix webserver#901', 'Link the agent-desk page'])
  // the stranger's pull request that Sebastiaan merged: the line and the story
  assert.equal(pub.activity.find((a) => a.text.startsWith('merged HobbyHub#6')).text, 'merged HobbyHub#6 — a pull request from someone else')
  assert.equal(owner.activity.find((a) => a.text.startsWith('merged HobbyHub#6')).text, 'merged HobbyHub#6 — A stranger title')
  assert.equal(pub.thread.title, 'HobbyHub#6 · a pull request from someone else')
  assert.equal(owner.thread.title, 'HobbyHub#6 · A stranger title')
  assert.deepEqual(log.lines, [])
})

test('a private repo the settings name but that is not watched still counts as private', async () => {
  // Only the public repos are watched; the gate's repo and the one with its
  // own default branch are known from the settings alone.
  const c = liveCollector(liveGh(), logLines(), ['vanoorschot-dev/agent-desk', 'SebastiaanvanOorschot/HobbyHub'])
  await c.run(NOW)
  const pub = c.state.feeds.public
  assert.equal(c.state.lastError, null)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /assistant#|webserver/)
  assert.equal(pub.thread.title, 'agent-desk#7 · Example earlier change')
  assert.ok(pub.activity.some((a) => a.text === 'pushed 1 commit to agent-desk'))
  assert.throws(() => assertNoPrivateNames({ text: 'see webserver#911' }, c.state.snapshot), /private repo/)
})

// --- installs through the VM 100 updater ---------------------------------------

const MERGE = 'c'.repeat(40)
const INSTALLED = 'b'.repeat(40)
const UPDATER_HAND_OFF = [
  `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS`,
  'Merge here: https://github.com/vanoorschot-dev/assistant/pull/950',
  'Install: https://github.com/vanoorschot-dev/assistant/blob/master/docs/runbook.md#step-20',
  'Install by: updater'
].join('\n')

// The updater repo with one merged install #901 the updater may do.
// `compare` is GitHub's status of merge...<later commit>, or an Error, or a
// function of the later commit giving either; `calls` collects a 'compare'
// per compare asked; `comments` and `labelAt` (minutes ago) are #901's;
// `files` are the files its pull request changed.
function updaterGh(state) {
  const base = '/repos/vanoorschot-dev/assistant'
  const routes = [
    [`${base}/compare/`, (path) => {
      state.calls.push('compare')
      const later = path.match(/\.\.\.([0-9a-f]{40})/)[1]
      const status = typeof state.compare === 'function' ? state.compare(later) : state.compare
      if (status instanceof Error) throw status
      return { status }
    }],
    [`${base}/issues?state=all&labels=needs-install`, () => [{ number: 901, state: 'closed', title: 'Updater change', html_url: 'u901', created_at: ago(900), closed_at: ago(30) }]],
    [`${base}/issues/901/comments`, () => state.comments ?? [{ user: { login: 'vanoorschot-assistant' }, body: UPDATER_HAND_OFF, created_at: ago(40) }]],
    [`${base}/issues/901/events`, () => [{ event: 'labeled', label: { name: 'needs-install' }, created_at: ago(state.labelAt ?? 35) }]],
    [`${base}/pulls/950/files`, () => state.files ?? [{ filename: 'projects/agent-factory/results/doorbell/secretary-doorbell' }]],
    [`${base}/pulls/950`, () => ({ number: 950, merged_at: ago(30), merge_commit_sha: MERGE, body: 'Closes #901', changed_files: state.files?.length ?? 1 })],
    [`${base}/actions/runs`, () => ({ workflow_runs: [] })],
    [`${base}/`, () => []],
    [base, () => ({ private: true })]
  ]
  const get = async (path) => {
    const route = routes.find(([prefix]) => path.startsWith(prefix))
    if (!route) throw new Error(`unexpected ${path}`)
    return route[1](path)
  }
  return { get, getNewest: get, getAll: get }
}

// A collector of the updater repo whose update state is `update` (a body
// as the updater sends it), after one run. Its records of installs done
// are in `dataDir` (in memory without one), read at the start as the
// service does.
async function updaterCollector({ compare = 'ahead', update = { state: 'installed', installedCommit: INSTALLED, checkedAt: ago(1) }, onFeeds, dataDir = null, log = logLines(), files } = {}) {
  const state = { compare, calls: [], files }
  const vmUpdate = createVmUpdateStore()
  if (update) vmUpdate.save(parseVmUpdate(JSON.stringify(vmUpdateBody(update))))
  const updaterDone = createUpdaterDoneStore(dataDir, log)
  await updaterDone.load()
  const config = testConfig({ repos: ['vanoorschot-dev/assistant'], gateRepos: [] })
  const c = createCollector({ config, gh: updaterGh(state), usage, events: createEventStore(), vmUpdate, updaterDone, onFeeds, log })
  await c.run(NOW)
  return { c, state, vmUpdate, log }
}
const installTitle = (c) => c.state.feeds.owner.waiting.find((w) => w.kind === 'install')?.title.split(' — ')[0] ?? null

test('an install the updater did (the installed commit contains its merge) leaves without his report', async () => {
  for (const compare of ['ahead', 'identical']) {
    const { c, state } = await updaterCollector({ compare })
    assert.equal(installTitle(c), null, compare)
    assert.deepEqual(state.calls, ['compare'])
    // the public feed counts it no more either
    assert.equal(c.state.feeds.public.stats.waiting, 0)
  }
})

test('a pull request that also changed a runbook is installed by hand, whatever the update state', async () => {
  const files = [{ filename: 'projects/agent-factory/results/doorbell/secretary-doorbell' }, { filename: 'projects/x/results/y/runbook.md' }]
  const { c, state } = await updaterCollector({ files })
  assert.equal(c.state.snapshot.repos[0].installs[0].updater, null)
  assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
  assert.deepEqual(state.calls, [])
})

test('not contained yet (behind, diverged): the row waits for the updater and his passkey', async () => {
  for (const compare of ['behind', 'diverged']) {
    const { c } = await updaterCollector({ compare })
    assert.equal(installTitle(c), 'VM 100 updater: install assistant#901', compare)
  }
})

test('an unknown update state or a compare that fails keeps the hand row', async () => {
  // never received, too old, too far ahead: GitHub isn't even asked
  for (const update of [null, { state: 'installed', installedCommit: INSTALLED, checkedAt: ago(6) }, { state: 'installed', installedCommit: INSTALLED, checkedAt: new Date(NOW + 2 * 60_000).toISOString() }]) {
    const { c, state } = await updaterCollector({ update })
    assert.equal(c.state.feeds.owner.vmUpdate.state, 'unknown')
    assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
    assert.deepEqual(state.calls, [])
  }
  // no installed commit to compare with
  assert.equal(installTitle((await updaterCollector({ update: { state: 'idle', mode: null, installedCommit: null } })).c), 'Desktop session: install assistant#901 by hand')
  // GitHub fails: unknown, so by hand, and asked again at the next run
  const { c, state } = await updaterCollector({ compare: new Error('GitHub answered 502') })
  assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
  state.compare = 'ahead'
  await c.run(NOW)
  assert.equal(installTitle(c), null)
  assert.deepEqual(state.calls, ['compare', 'compare'])
})

test('a new update state compares once, then pushes only the owner feed', async () => {
  const pushed = []
  const { c, state, vmUpdate } = await updaterCollector({ compare: 'behind', onFeeds: (feeds, options) => pushed.push(Boolean(options?.ownerOnly)) })
  assert.equal(installTitle(c), 'VM 100 updater: install assistant#901')
  const publicBefore = c.state.feeds.public
  // the updater installed a newer commit
  state.compare = 'ahead'
  vmUpdate.save(parseVmUpdate(JSON.stringify(vmUpdateBody({ state: 'installed', installedCommit: 'd'.repeat(40), checkedAt: ago(0) }))))
  await c.vmUpdateArrived(NOW)
  assert.equal(installTitle(c), null)
  assert.equal(c.state.feeds.owner.vmUpdate.state, 'installed')
  assert.equal(c.state.feeds.public, publicBefore)
  assert.deepEqual(pushed, [false, true])
  // the same state again asks GitHub nothing new: the install is recorded
  await c.vmUpdateArrived(NOW)
  assert.deepEqual(state.calls, ['compare', 'compare'])
})

const LATER = 6 * 60_000

test('an install the updater did stays done when the state turns unknown', async () => {
  const { c } = await updaterCollector()
  assert.equal(installTitle(c), null)
  const publicCount = c.state.feeds.public.stats.waiting
  c.rebuildOwner(NOW + LATER)
  assert.equal(c.state.feeds.owner.vmUpdate.state, 'unknown')
  assert.equal(installTitle(c), null)
  await c.run(NOW + LATER)
  assert.equal(installTitle(c), null)
  assert.equal(c.state.feeds.public.stats.waiting, publicCount)
})

test("an install the updater did stays done when the bot's hand-off is older than the comments read", async () => {
  const { c, state } = await updaterCollector()
  // after 30 days the hand-off is no longer among the comments read
  state.comments = []
  await c.run(NOW)
  assert.equal(c.state.snapshot.repos[0].installs[0].updater, null)
  assert.equal(installTitle(c), null)
})

test('the record of an install the updater did survives a restart of the desk', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'done-'))
  await updaterCollector({ dataDir })
  // the restarted desk has no update state yet, and GitHub isn't asked
  const { c, state } = await updaterCollector({ dataDir, update: null })
  assert.equal(c.state.feeds.owner.vmUpdate.state, 'unknown')
  assert.equal(installTitle(c), null)
  assert.deepEqual(state.calls, [])
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'updater-installs.json'), 'utf8')).items, [{ repo: 'vanoorschot-dev/assistant', number: 901, mergeCommit: MERGE, at: new Date(NOW).toISOString() }])
})

test('two records saved at once both reach the file, without a temporary file left', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'done-'))
  const store = createUpdaterDoneStore(dataDir)
  await Promise.all([
    store.record([{ repo: 'vanoorschot-dev/assistant', number: 901, mergeCommit: MERGE }], NOW),
    store.record([{ repo: 'vanoorschot-dev/assistant', number: 902, mergeCommit: INSTALLED }], NOW)
  ])
  const restarted = createUpdaterDoneStore(dataDir)
  await restarted.load()
  assert.equal(restarted.isDone('vanoorschot-dev/assistant', { number: 901, updater: null }), true)
  assert.equal(restarted.isDone('vanoorschot-dev/assistant', { number: 902, updater: null }), true)
  assert.deepEqual(await readdir(dataDir), ['updater-installs.json'])
})

test('a missing or unreadable record file means nothing recorded: the hand row as before', async () => {
  const missing = await mkdtemp(join(tmpdir(), 'done-'))
  const first = await updaterCollector({ dataDir: missing, update: null })
  assert.equal(installTitle(first.c), 'Desktop session: install assistant#901 by hand')
  assert.deepEqual(first.log.lines, [])

  const corrupt = await mkdtemp(join(tmpdir(), 'done-'))
  await writeFile(join(corrupt, 'updater-installs.json'), '{"items": [')
  const second = await updaterCollector({ dataDir: corrupt, update: null })
  assert.equal(installTitle(second.c), 'Desktop session: install assistant#901 by hand')
  assert.match(second.log.lines.join('\n'), /updater-installs\.json unreadable, nothing recorded/)

  // records that aren't records don't count either
  const odd = await mkdtemp(join(tmpdir(), 'done-'))
  await writeFile(join(odd, 'updater-installs.json'), JSON.stringify({ version: 1, items: [{ repo: 'vanoorschot-dev/assistant', number: '901', mergeCommit: MERGE, at: ago(1) }, null] }))
  assert.equal(installTitle((await updaterCollector({ dataDir: odd, update: null })).c), 'Desktop session: install assistant#901 by hand')
})

test('the install label set again after the record brings the row back by hand', async () => {
  const { c, state } = await updaterCollector()
  assert.equal(installTitle(c), null)
  state.labelAt = -10 // ten minutes after the record
  await c.run(NOW + LATER)
  assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
})

test('a newer hand-off by hand after the record brings the row back by hand; one through the updater does not', async () => {
  const { c, state } = await updaterCollector()
  assert.equal(installTitle(c), null)
  const first = { user: { login: 'vanoorschot-assistant' }, body: UPDATER_HAND_OFF, created_at: ago(40) }
  // the issue reopened, a second change merged, handed off five minutes after the record; the label is unchanged
  const byHand = UPDATER_HAND_OFF.replace('\nInstall by: updater', '')
  state.comments = [first, { user: { login: 'vanoorschot-assistant' }, body: byHand, created_at: ago(-5) }]
  await c.run(NOW + LATER)
  assert.equal(c.state.snapshot.repos[0].installs[0].updater, null)
  assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
  // the same newer hand-off through the updater, for the recorded merge: still done
  state.comments = [first, { ...first, created_at: ago(-5) }]
  await c.run(NOW + LATER)
  assert.equal(installTitle(c), null)
})

test('the public count does not change when the update state turns unknown', async () => {
  const { c } = await updaterCollector({ compare: 'behind' })
  assert.equal(installTitle(c), 'VM 100 updater: install assistant#901')
  assert.equal(c.state.feeds.public.stats.waiting, 1)
  c.rebuild(NOW + LATER)
  assert.equal(installTitle(c), 'Desktop session: install assistant#901 by hand')
  assert.equal(c.state.feeds.public.stats.waiting, 1)
})

test('a put back version: the row says the updater will not ask again, only when its request held the merge', async () => {
  const REQUEST = 'e'.repeat(40)
  const putBack = { state: 'put_back', reason: 'check_failed', requestCommit: REQUEST, installedCommit: INSTALLED, checkedAt: ago(1) }
  const meta = (c) => c.state.feeds.owner.waiting.find((w) => w.kind === 'install').meta
  // the request held this merge commit, the installed commit doesn't
  const held = await updaterCollector({ update: putBack, compare: (later) => (later === REQUEST ? 'ahead' : 'behind') })
  assert.equal(meta(held.c), 'the VM 100 updater put this version back and will not ask for it again; see the runbook')
  // a request without it: still waits for his passkey
  const other = await updaterCollector({ update: putBack, compare: 'behind' })
  assert.match(meta(other.c), /waits for your passkey approval/)
  // the same commits in another state: no request is compared
  const waiting = await updaterCollector({ update: { ...putBack, state: 'waiting', reason: null }, compare: (later) => (later === REQUEST ? 'ahead' : 'behind') })
  assert.match(meta(waiting.c), /waits for your passkey approval/)
  assert.deepEqual(waiting.state.calls, ['compare'])
})
