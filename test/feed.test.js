import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertNoPrivateNames, buildFeed, since, startingFeed } from '../src/feed.js'
import { createEventStore } from '../src/events.js'
import { NOW, agentEvent, ago, conversation, gate, keysDeep, rang, repoResult, usageReport } from './helpers.js'

// The event state after these events, as the collector hands it to the feed.
function agentsAfter(list, now = NOW) {
  const store = createEventStore()
  for (const e of list) store.apply(agentEvent(e))
  return store.view(now)
}

function input(over = {}) {
  const privRepo = repoResult({
    fullName: 'vanoorschot-dev/link-pilot',
    private: true,
    mergedPrs7d: 2,
    closedIssues7d: 1,
    activity: [{ at: ago(5), role: 'assistant', who: 'assistant', text: 'pushed 2 commits to link-pilot/fix', publicText: 'pushed 2 commits · private repo', private: true }],
    openTasks: [
      { kind: 'pr', number: 909, title: 'A rather long secret title for the task', url: 'u9', by: 'vanoorschot-assistant', updatedAt: ago(4), draft: false },
      { kind: 'issue', number: 905, title: 'Question', url: 'u5', by: 'vanoorschot-assistant', updatedAt: ago(9), draft: false }
    ],
    conversations: [
      conversation({ kind: 'pr', number: 909, title: 'A rather long secret title for the task', url: 'u9', createdAt: ago(10), labelled: true, labelAt: ago(4) }),
      conversation({ number: 905, title: 'Question', url: 'u5', labelled: true, labelAt: ago(9), botCommentUrl: 'u5#c1' })
    ],
    builder: { running: false, lastRunAt: ago(90) }
  })
  const pubRepo = repoResult({
    fullName: 'SebastiaanvanOorschot/HobbyHub',
    private: false,
    mergedPrs7d: 1,
    paLastAt: ago(20),
    activity: [{ at: ago(20), role: 'pa', who: 'PA', text: 'opened HobbyHub#2 — Agent desk', publicText: 'opened HobbyHub#2 — Agent desk', private: false }],
    openTasks: [{ kind: 'pr', number: 3, title: 'Draft', url: 'u3', by: 'SebastiaanvanOorschot', fromTeam: true, updatedAt: ago(30), draft: true }]
  })
  return {
    snapshot: {
      repos: [pubRepo, privRepo],
      thread: {
        repo: privRepo.repo,
        number: 8,
        title: 'Firewall logging check',
        url: 'u8',
        messages: [{ at: ago(70), role: 'pa', text: 'Opened: Firewall logging check', generic: 'Opens a pull request.' }]
      }
    },
    usage: usageReport(),
    agents: agentsAfter([{ kind: 'doorbell_rang', session: null, at: ago(3) }]),
    health: [
      { name: 'web vm', status: 'up', lastPing: ago(3), uptime: 99.5 },
      { name: 'pve heartbeat', status: 'down', lastPing: ago(90), uptime: 97 }
    ],
    now: NOW,
    ...over
  }
}

test('owner feed has the details', () => {
  const f = buildFeed('owner', input())
  assert.equal(f.viewer, 'owner')
  assert.equal(f.status.state, 'working')
  // no board: no card is known to be In progress
  assert.equal(f.status.text, '1 agent working')
  assert.equal(f.stats.tasksDone7d, 4)
  assert.equal(f.stats.prsMerged7d, 3)
  assert.equal(f.stats.waiting, 2)
  assert.equal(f.stats.uptime30d, 97)
  assert.deepEqual(f.waiting, [
    { kind: 'answer', title: 'Answer link-pilot#905 — Question', meta: 'the agents need your answer', at: ago(9), url: 'u5#c1', action: 'Answer' },
    { kind: 'answer', title: 'Answer link-pilot#909 — A rather long secret title for the task', meta: 'the agents need your answer', at: ago(4), url: 'u9', action: 'Answer' }
  ])
  assert.equal(f.waitingNotShown, 0)
  assert.equal(f.activity[0].text, 'pushed 2 commits to link-pilot/fix')
  assert.equal(f.map.groups[1].repos[0].name, 'link-pilot')
  assert.equal(f.map.groups[1].repos[0].tasks[0].text.length <= 24, true)
  assert.equal(f.map.groups[1].repos[0].tasks[0].state, 'working')
  assert.equal(f.thread.url, 'u8')
  assert.equal(f.health[1].ok, false)
  assert.match(f.health[0].text, /up · last ping 3 min ago/)
})

test('public feed hides private names, task text and server details', () => {
  const inp = input()
  const f = buildFeed('public', inp)
  assert.equal(f.viewer, 'public')
  assert.equal(f.status.text, '1 agent working')
  assert.deepEqual(f.waiting, [])
  assert.equal(f.activity[0].text, 'pushed 2 commits · private repo')
  assert.equal(f.map.groups[1].repos[0].name, 'private repo')
  assert.equal(f.map.groups[1].repos[0].tasks[0].text, 'private task')
  assert.equal(f.map.groups[0].repos[0].name, 'HobbyHub')
  assert.equal(f.map.groups[0].repos[0].tasks[0].status, 'draft')
  assert.equal(f.thread.title, 'task in a private repo · content hidden')
  assert.equal(f.thread.url, null)
  assert.equal(f.thread.messages[0].text, 'Opens a pull request.')
  assert.deepEqual(f.health.map((h) => h.name), ['web', 'host'])
  assert.equal(f.health[1].text, 'needs attention')
  assert.doesNotThrow(() => assertNoPrivateNames(f, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(f), /secret title|Firewall|link-pilot/i)
})

// input() with these cards In progress on the board (item keys, as readBoard gives them).
const withInProgress = (inProgress, over = {}) => {
  const inp = input(over)
  inp.snapshot.board = { cards: [], inProgress }
  return inp
}

test('"working on" names the one card In progress without the label; in public a private repo stays unnamed', () => {
  const inp = withInProgress(['vanoorschot-dev/link-pilot#901'])
  assert.equal(buildFeed('owner', inp).status.text, 'working on link-pilot#901')
  const pub = buildFeed('public', inp)
  assert.equal(pub.status.text, 'working on 1 task')
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|#901/)
})

test('"working on" names a public repo\'s card in both feeds', () => {
  const inp = withInProgress(['sebastiaanvanoorschot/hobbyhub#902'])
  assert.equal(buildFeed('owner', inp).status.text, 'working on HobbyHub#902')
  assert.equal(buildFeed('public', inp).status.text, 'working on HobbyHub#902')
})

test('"working on" never names an open bot issue that is not In progress', () => {
  // input() has open tasks by the bot; the board has nothing In progress.
  for (const viewer of ['owner', 'public']) {
    assert.equal(buildFeed(viewer, withInProgress([])).status.text, '1 agent working')
  }
})

test('"working on" skips a card In progress that waits for his answer', () => {
  // link-pilot#905 has the waiting label in input()
  assert.equal(buildFeed('owner', withInProgress(['vanoorschot-dev/link-pilot#905'])).status.text, '1 agent working')
  // the labelled card doesn't count: the other one is the only card left
  assert.equal(buildFeed('owner', withInProgress(['vanoorschot-dev/link-pilot#905', 'vanoorschot-dev/link-pilot#901'])).status.text, 'working on link-pilot#901')
})

test('"working on" names no card when more than one is In progress, or one in a repo the desk does not watch', () => {
  const two = withInProgress(['vanoorschot-dev/link-pilot#901', 'sebastiaanvanoorschot/hobbyhub#902'])
  for (const viewer of ['owner', 'public']) assert.equal(buildFeed(viewer, two).status.text, '1 agent working')
  assert.equal(buildFeed('owner', withInProgress(['vanoorschot-dev/assistant#901'])).status.text, '1 agent working')
})

test('a card In progress while the Secretary is not working: idle, no card named', () => {
  const f = buildFeed('owner', withInProgress(['vanoorschot-dev/link-pilot#901'], { agents: undefined }))
  assert.equal(f.status.state, 'idle')
  assert.equal(f.status.text, 'idle')
})

test('a public repo text that names a private repo is shown without it', () => {
  const pubRepo = repoResult({
    fullName: 'SebastiaanvanOorschot/HobbyHub',
    private: false,
    activity: [
      { at: ago(2), role: 'assistant', who: 'assistant', text: 'merged HobbyHub#4 — Link the link-pilot page', publicText: 'merged HobbyHub#4 — Link the link-pilot page', publicPlain: 'merged HobbyHub#4', private: false },
      { at: ago(3), role: 'assistant', who: 'assistant', text: 'pushed 1 commit to HobbyHub/link-pilot-page', publicText: 'pushed 1 commit to HobbyHub/link-pilot-page', publicPlain: 'pushed 1 commit to HobbyHub', private: false },
      { at: ago(4), role: 'pa', who: 'PA', text: 'opened HobbyHub#2 — Agent desk', publicText: 'opened HobbyHub#2 — Agent desk', publicPlain: 'opened HobbyHub#2', private: false }
    ],
    openTasks: [
      { kind: 'pr', number: 4, title: 'Fix link-pilot', url: 'u4', by: 'vanoorschot-assistant', fromTeam: true, updatedAt: ago(2), draft: false },
      { kind: 'issue', number: 6, title: 'Dark mode', url: 'u6', by: 'SebastiaanvanOorschot', fromTeam: true, updatedAt: ago(5), draft: false }
    ]
  })
  const snapshot = { repos: [pubRepo, repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true })], thread: null }
  const pub = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(pub, snapshot))
  assert.deepEqual(pub.activity.map((a) => a.text), ['merged HobbyHub#4', 'pushed 1 commit to HobbyHub', 'opened HobbyHub#2 — Agent desk'])
  assert.deepEqual(pub.map.groups[0].repos[0].tasks.map((t) => t.text), ['private task', 'Dark mode'])
  const owner = buildFeed('owner', { snapshot, usage: null, health: null, now: NOW })
  assert.equal(owner.activity[0].text, 'merged HobbyHub#4 — Link the link-pilot page')
  assert.equal(owner.map.groups[0].repos[0].tasks[0].text, 'Fix link-pilot')
})

// An open task on the map as readRepo gives it.
const task = (kind, number, title, author) => ({ kind, number, title, url: `u${number}`, by: author, fromTeam: ['SebastiaanvanOorschot', 'vanoorschot-assistant'].includes(author), updatedAt: ago(number), draft: false })

test("someone else's titles are generic in the public feed; ours are shown", () => {
  const pubRepo = repoResult({
    fullName: 'SebastiaanvanOorschot/HobbyHub',
    private: false,
    openTasks: [task('issue', 1, 'Fix webserver#901', 'stranger'), task('pr', 2, 'A plain title', 'stranger')]
  })
  const ours = repoResult({
    fullName: 'vanoorschot-dev/agent-desk',
    private: false,
    openTasks: [task('pr', 3, 'From the bot', 'vanoorschot-assistant'), task('issue', 4, 'From Sebastiaan', 'SebastiaanvanOorschot')]
  })
  // webserver didn't load this round: the settings still know it
  const snapshot = { repos: [pubRepo, ours], known: ['vanoorschot-dev/webserver'], thread: null }
  const pub = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.deepEqual(pub.map.groups[0].repos.map((r) => r.tasks.map((t) => t.text)), [
    ['an issue from someone else', 'a pull request from someone else'],
    ['From the bot', 'From Sebastiaan']
  ])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /webserver|A plain title/)
  const owner = buildFeed('owner', { snapshot, usage: null, health: null, now: NOW })
  assert.deepEqual(owner.map.groups[0].repos[0].tasks.map((t) => t.text), ['Fix webserver#901', 'A plain title'])
})

test("the story of someone else's pull request: its title and words are generic in public", () => {
  const repo = repoResult({ fullName: 'SebastiaanvanOorschot/HobbyHub', private: false })
  const thread = {
    repo: repo.repo,
    number: 6,
    title: 'A stranger title',
    fromTeam: false,
    url: 'u6',
    messages: [
      // the builder has a role, but its words aren't the bot's or Sebastiaan's
      { at: ago(30), role: 'builder', fromTeam: false, text: 'A workflow comment', generic: 'Comments.' },
      { at: ago(20), role: 'me', fromTeam: true, text: 'Looks good', generic: 'Comments.' },
      { at: ago(10), role: 'me', fromTeam: true, text: 'Merged.', generic: 'Merges. Nothing ships without this step.' }
    ]
  }
  const input = { snapshot: { repos: [repo], thread }, usage: null, health: null, now: NOW }
  const pub = buildFeed('public', input)
  assert.equal(pub.thread.title, 'HobbyHub#6 · a pull request from someone else')
  assert.equal(pub.thread.url, 'u6')
  assert.deepEqual(pub.thread.messages.map((m) => m.text), ['Comments.', 'Looks good', 'Merged.'])
  const owner = buildFeed('owner', input)
  assert.equal(owner.thread.title, 'HobbyHub#6 · A stranger title')
  assert.equal(owner.thread.messages[0].text, 'A workflow comment')
})

test('a public item that would still name a private repo is left out, not the whole feed', () => {
  const leftOut = []
  const pubRepo = repoResult({
    fullName: 'SebastiaanvanOorschot/HobbyHub',
    private: false,
    activity: [
      { id: 'e2', at: ago(2), role: 'me', who: 'Sebastiaan', text: 'x', publicText: 'pushed to link-pilot', publicPlain: 'pushed to link-pilot', repo: 'SebastiaanvanOorschot/HobbyHub', private: false },
      { at: ago(3), role: 'me', who: 'Sebastiaan', text: 'closed HobbyHub#5', publicText: 'closed HobbyHub#5', publicPlain: 'closed HobbyHub#5', repo: 'SebastiaanvanOorschot/HobbyHub', private: false }
    ]
  })
  const thread = { repo: pubRepo.repo, number: 4, title: 'Link link-pilot', fromTeam: true, url: 'u4', messages: [] }
  const snapshot = { repos: [pubRepo, repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true })], thread }
  const pub = buildFeed('public', { snapshot, usage: null, health: null, now: NOW, onLeftOut: (key) => leftOut.push(key) })
  assert.deepEqual(pub.activity.map((a) => a.text), ['closed HobbyHub#5'])
  assert.equal(pub.latest.text, 'closed HobbyHub#5')
  assert.equal(pub.thread.title, 'no finished task yet this week')
  assert.doesNotThrow(() => assertNoPrivateNames(pub, snapshot))
  assert.deepEqual(leftOut, ['activity SebastiaanvanOorschot/HobbyHub event e2', 'story SebastiaanvanOorschot/HobbyHub#4'])
  // the owner feed keeps everything
  assert.equal(buildFeed('owner', { snapshot, usage: null, health: null, now: NOW }).activity.length, 2)
})

test('a public repo whose own name names a private repo is shown as private', () => {
  const agents = agentsAfter([{ kind: 'subagent_start', agentType: 'worker', at: ago(2), repo: 'SebastiaanvanOorschot/link-pilot-docs' }])
  const docs = repoResult({ fullName: 'SebastiaanvanOorschot/link-pilot-docs', private: false, openTasks: [task('issue', 1, 'Docs', 'SebastiaanvanOorschot')] })
  const snapshot = { repos: [docs, repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true })], thread: null }
  const pub = buildFeed('public', { snapshot, usage: null, health: null, agents, now: NOW })
  assert.deepEqual(pub.map.groups[0].repos, [{ name: 'private repo', agent: 'pa', tasks: [{ text: 'private task', status: 'open', state: 'idle' }] }])
  assert.equal(pub.recent[0].text, 'started working in a private repo')
  assert.doesNotThrow(() => assertNoPrivateNames(pub, snapshot))
})

test('the starting feed has no repo data and passes the leak check', () => {
  const f = startingFeed(NOW)
  assert.equal(f.viewer, 'public')
  assert.equal(f.status.text, 'the desk is starting')
  assert.deepEqual(f.activity, [])
  assert.deepEqual(f.waiting, [])
  assert.equal(f.thread.messages.length, 0)
  assert.doesNotThrow(() => assertNoPrivateNames(f, input().snapshot))
})

test('public check names are unique', () => {
  const health = ['pve heartbeat', 'web vm', 'agent vm', 'pve alerts', 'builder vm', 'something else', 'another'].map((name) => ({ name, status: 'up', lastPing: ago(1), uptime: 100 }))
  const f = buildFeed('public', input({ health }))
  assert.deepEqual(f.health.map((h) => h.name), ['host', 'web', 'agents', 'alerts', 'builder', 'server', 'server 2'])
})

test('the leak check stops a public feed that names a private repo', () => {
  const inp = input()
  const f = buildFeed('owner', inp)
  assert.throws(() => assertNoPrivateNames(f, inp.snapshot), /private repo/)
})

test('a quiet desk without any data still makes a valid feed', () => {
  const f = buildFeed('public', { snapshot: null, usage: null, health: null, now: NOW })
  assert.equal(f.status.state, 'idle')
  assert.equal(f.stats.uptime30d, null)
  assert.equal(f.thread.messages.length, 0)
  assert.equal(f.latest.text, 'no activity yet')
  assert.equal('usage' in f, false)
  assert.equal(f.map.pillar.sessions, 0)
  assert.deepEqual(f.recent, [])
  assert.equal(f.map.agents.find((a) => a.id === 'worker').state, 'idle')
  assert.deepEqual(buildFeed('owner', { snapshot: null, usage: null, health: null, now: NOW }).usage.days, [])
})

const agent = (f, id) => f.map.agents.find((a) => a.id === id)

// The desk's input with the PA status repo, whose "PA status" issue says
// the PA was last active at `lastActiveAt` (readRepo's paStatus).
function withPaStatus(lastActiveAt) {
  const base = input()
  const desk = repoResult({ fullName: 'vanoorschot-dev/agent-desk', private: false, paStatus: { numbers: [40], lastActiveAt } })
  return { ...base, snapshot: { ...base.snapshot, repos: [...base.snapshot.repos, desk] } }
}
const paTile = (f) => agent(f, 'pa')

test('the PA works until 20 minutes after its last active time, in both feeds', () => {
  for (const viewer of ['public', 'owner']) {
    const f = buildFeed(viewer, withPaStatus(ago(5)))
    assert.deepEqual(paTile(f), { id: 'pa', name: 'PA', note: 'Claude app', side: 'left', state: 'working', since: ago(5), status: 'working', star: true })
  }
  assert.equal(paTile(buildFeed('public', withPaStatus(ago(19.9)))).state, 'working')
})

test('20 minutes after its last active time the PA is idle since then, never stale', () => {
  for (const viewer of ['public', 'owner']) {
    const f = buildFeed(viewer, withPaStatus(ago(30)))
    // idle since the end of the 20 minutes; its last commit (20 min ago) is older
    assert.deepEqual(paTile(f), { id: 'pa', name: 'PA', note: 'Claude app', side: 'left', state: 'idle', since: ago(10), status: 'idle 10 min', star: true })
  }
  assert.equal(paTile(buildFeed('public', withPaStatus(ago(20)))).state, 'idle')
})

test('the PA is idle for a time ahead of the clock, or without a time', () => {
  const ahead = buildFeed('public', withPaStatus(ago(-5)))
  // as without the issue: idle since its last commit
  assert.deepEqual([paTile(ahead).state, paTile(ahead).since, paTile(ahead).status], ['idle', ago(20), 'idle 20 min'])
  assert.deepEqual(paTile(buildFeed('public', withPaStatus(null))), paTile(buildFeed('public', input())))
  assert.equal(paTile(buildFeed('public', input())).state, 'idle')
})

test('the public feed shows only the PA state, nothing of its status issue', () => {
  const working = buildFeed('public', withPaStatus(ago(5)))
  const idle = buildFeed('public', withPaStatus(ago(30)))
  for (const f of [working, idle]) {
    const text = JSON.stringify(f)
    assert.doesNotMatch(text, /PA status|PA last active|agent-desk#40/)
    assert.doesNotThrow(() => assertNoPrivateNames(f, withPaStatus(ago(5)).snapshot))
  }
})

test('right after a restart of the desk, no news instead of idle', () => {
  // The exporter says active, but no event says so: nothing is known yet.
  const quiet = buildFeed('owner', input({ agents: undefined, usage: usageReport({ assistant: { active: true, lastActivityAt: ago(30) } }) }))
  assert.equal(quiet.status.state, 'idle')
  for (const id of ['assistant', 'worker', 'reviewer', 'security-officer']) {
    assert.equal(agent(quiet, id).state, 'idle')
    assert.equal(agent(quiet, id).status, 'No news')
  }
})

test('an empty session only: the Secretary is not working', () => {
  const f = buildFeed('owner', input({ agents: agentsAfter([{ session: 'remote-control', at: ago(45) }]) }))
  assert.equal(agent(f, 'assistant').state, 'idle')
  assert.equal(agent(f, 'assistant').status, 'No news')
  assert.equal(f.status.state, 'idle')
  assert.equal(f.map.pillar.working, 0)
})

test('an empty session next to a working one shows the work', () => {
  const f = buildFeed('owner', input({
    agents: agentsAfter([
      { session: 'remote-control', at: ago(45) },
      { session: 'mine', at: ago(10) },
      { session: 'mine', kind: 'subagent_start', agentType: 'worker', at: ago(8) },
      { session: 'mine', kind: 'subagent_start', agentType: 'reviewer', at: ago(3) }
    ])
  }))
  assert.equal(agent(f, 'assistant').state, 'working')
  assert.equal(agent(f, 'assistant').since, ago(8))
  assert.equal(agent(f, 'worker').status, 'working')
  assert.equal(agent(f, 'reviewer').status, 'reviewing')
  assert.equal(f.map.pillar.working, 3)
  assert.deepEqual(f.map.links, [{ from: 'reviewer', to: 'assistant', kind: 'review' }])
})

test('a finished subagent is idle since its stop', () => {
  const f = buildFeed('owner', input({
    agents: agentsAfter([{ kind: 'subagent_start', agentType: 'worker', at: ago(8) }, { kind: 'subagent_stop', agentType: 'worker', at: ago(4) }])
  }))
  assert.equal(agent(f, 'worker').state, 'idle')
  assert.equal(agent(f, 'worker').status, 'idle 4 min')
  assert.equal(agent(f, 'worker').since, ago(4))
})

test('a run without a sign of life: the real number of minutes', () => {
  const agents = agentsAfter([rang(ago(35))])
  const f = buildFeed('owner', input({ agents }))
  const secretary = agent(f, 'assistant')
  assert.equal(secretary.state, 'stale')
  assert.equal(secretary.status, 'No sign of life for 35 min')
  assert.equal(secretary.since, ago(15))
  assert.equal(f.status.state, 'idle')
  const worker = agent(buildFeed('owner', input({ agents: agentsAfter([{ kind: 'subagent_start', agentType: 'worker', at: ago(21) }]) })), 'worker')
  assert.equal(worker.status, 'No sign of life for 21 min')
})

test('a failed run: the Secretary says so until the next run starts', () => {
  const failed = buildFeed('owner', input({ agents: agentsAfter([rang(ago(30)), { kind: 'doorbell_done', session: null, at: ago(10), data: { result: 'failed' } }]) }))
  assert.equal(agent(failed, 'assistant').state, 'idle')
  assert.equal(agent(failed, 'assistant').status, 'Last run failed')
  assert.equal(failed.recent[0].text, 'run failed')
  const ok = buildFeed('owner', input({ agents: agentsAfter([rang(ago(30)), { kind: 'doorbell_done', session: null, at: ago(10), data: { result: 'ok' } }]) }))
  assert.equal(agent(ok, 'assistant').status, 'idle 10 min')
  assert.equal(ok.recent[0].text, 'run finished')
  const next = buildFeed('owner', input({ agents: agentsAfter([rang(ago(30)), { kind: 'doorbell_done', session: null, at: ago(10), data: { result: 'failed' } }, rang(ago(1))]) }))
  assert.equal(agent(next, 'assistant').status, 'working')
})

test('a new role shows up in the flow, the map and the count', () => {
  const f = buildFeed('public', input({ agents: agentsAfter([{ kind: 'subagent_start', agentType: 'security-officer', at: ago(2), repo: 'vanoorschot-dev/link-pilot' }]) }))
  assert.deepEqual(f.map.flow, ['me', 'assistant', 'worker', 'reviewer', 'security-officer', 'platform-optimizer', 'builder'])
  assert.deepEqual(agent(f, 'security-officer'), { id: 'security-officer', name: 'Security officer', note: 'subagent', side: 'left', state: 'working', since: ago(2), status: 'checking security' })
  assert.deepEqual(f.map.agents.map((a) => a.id), ['pa', 'reviewer', 'security-officer', 'me', 'assistant', 'builder', 'worker', 'platform-optimizer'])
  assert.equal(f.stats.roles, 6)
  assert.equal(f.map.pillar.roles, 6)
  assert.equal(f.map.pillar.working, 2)
  assert.deepEqual(f.recent[0], { at: ago(2), who: 'security-officer', text: 'started a security check in a private repo' })
})

test('the platform optimizer is on the desk like the other subagents', () => {
  const at = (events) => buildFeed('public', input({ agents: agentsAfter(events) }))
  const start = { kind: 'subagent_start', agentType: 'platform-optimizer', at: ago(6), repo: 'SebastiaanvanOorschot/HobbyHub' }
  const busy = at([start])
  assert.deepEqual(busy.map.flow.slice(-2), ['platform-optimizer', 'builder'])
  assert.deepEqual(agent(busy, 'platform-optimizer'), { id: 'platform-optimizer', name: 'Platform optimizer', note: 'subagent', side: 'right', state: 'working', since: ago(6), status: 'looking over the factory' })
  assert.equal(busy.status.state, 'working')
  assert.deepEqual(busy.recent[0], { at: ago(6), who: 'platform-optimizer', text: 'started a round in HobbyHub' })
  const done = at([start, { kind: 'subagent_stop', agentType: 'platform-optimizer', at: ago(2), repo: 'SebastiaanvanOorschot/HobbyHub' }])
  assert.deepEqual(agent(done, 'platform-optimizer'), { id: 'platform-optimizer', name: 'Platform optimizer', note: 'subagent', side: 'right', state: 'idle', since: ago(2), status: 'idle 2 min' })
  assert.deepEqual(done.recent[0], { at: ago(2), who: 'platform-optimizer', text: 'finished in HobbyHub' })
  // Only that he exists and whether he works: nothing about spending.
  assert.equal('usage' in busy, false)
})

// Two watched repos with what waits on Sebastiaan, for the waiting tests.
function waitingInput(privConversations, pubConversations = []) {
  const priv = repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true, conversations: privConversations })
  const pub = repoResult({ fullName: 'SebastiaanvanOorschot/HobbyHub', private: false, conversations: pubConversations })
  return input({ snapshot: { repos: [pub, priv], thread: null }, agents: undefined, timeZone: 'Europe/Amsterdam' })
}
// The link exactly as the Secretary's hand-off gives it, query and all.
const compare = { url: 'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1?quick_pull=1&title=Make+a+PR&body=Closes+%23901', head: 'vanoorschot-assistant:b1' }
const handOff = `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS`
const card = { repo: { fullName: 'vanoorschot-dev/link-pilot', name: 'link-pilot' }, number: 906, title: 'Example card', url: 'u6', at: ago(15), boardUrl: 'https://github.com/orgs/vanoorschot-dev/projects/1' }
const install = (runbook, over = {}) => ({ kind: 'issue', number: 905, title: 'Example install', url: 'u5', createdAt: ago(300), mergedAt: ago(30), labelAt: ago(25), runbook, handedOff: true, blockedBy: [], ...over })
const runbook = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md#step-3'

test('every kind of next step, with its button and link', () => {
  const inp = waitingInput([
    conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, botFirstLine: handOff, compare, botCommentUrl: 'c1' }),
    conversation({ number: 902, title: 'A question', labelled: true, labelAt: ago(40), botFirstLine: 'Which port should the service use?', botCommentUrl: 'c2' }),
    conversation({ number: 903, title: 'The fix', labelled: true, labelAt: ago(30), createdAt: ago(70), handedOff: true, botFirstLine: handOff }),
    conversation({ kind: 'pr', number: 904, title: 'Fix it', url: 'u4', createdAt: ago(20), closes: ['vanoorschot-dev/link-pilot#903'], gate: gate('success') })
  ])
  inp.snapshot.repos[1].installs = [install(runbook)]
  inp.snapshot.board = { cards: [card], inProgress: [] }
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [
    // green only says the hand-off was written: the meta sends him to the verdicts
    { kind: 'merge', title: 'Merge PR link-pilot#904 — Fix it', meta: 'review-gate green · check the verdicts on link-pilot#903 first · closes link-pilot#903', at: ago(20), url: 'u4', action: 'Merge' },
    // the link from the hand-off, not rebuilt: with its title and Closes
    { kind: 'open', title: 'Open the pull request for link-pilot#901 — Make a PR', meta: 'handed off, no pull request yet', at: ago(50), url: compare.url, action: 'Open PR' },
    { kind: 'answer', title: 'Answer link-pilot#902 — Which port should the service use?', meta: 'A question', at: ago(40), url: 'c2', action: 'Answer' },
    // the row says what ends it
    { kind: 'install', title: 'Desktop session: install link-pilot#905 by hand — Example install', meta: 'install it on the VM, then post your report starting with "Installed" (or "Install failed" if it didn\'t work) on link-pilot#905', at: ago(25), url: runbook, action: 'Runbook' },
    { kind: 'drag', title: 'Drag link-pilot#906 to Ready — Example card', meta: 'top of Backlog, nothing open blocks it', at: ago(15), url: card.boardUrl, action: 'Board' }
  ])
  // The drag row is a suggestion: it isn't counted as waiting.
  assert.equal(f.stats.waiting, 4)
  assert.equal(agent(f, 'me').status, '4 waiting')

  // The public feed only counts: no rows, no links, no titles.
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.waiting, [])
  assert.equal(pub.waitingNotShown, 0)
  assert.equal(pub.stats.waiting, 4)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|compare|quick_pull|Make a PR|runbook|projects\/1|Example card/)
})

test('only Backlog cards to drag: shown, but nothing counts as waiting', () => {
  const inp = waitingInput([])
  inp.snapshot.board = { cards: [card, { ...card, number: 907, at: ago(5) }], inProgress: [] }
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting.map((w) => w.kind), ['drag', 'drag'])
  assert.equal(f.stats.waiting, 0)
  assert.equal(agent(f, 'me').status, '0 waiting')
  assert.equal(agent(f, 'me').since, null)
  assert.equal(buildFeed('public', inp).stats.waiting, 0)
})

test('no link in the hand-off or no runbook step: the row has no button', () => {
  const inp = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, compare: { url: null, head: null } })])
  inp.snapshot.repos[1].installs = [install(null)]
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting.map((w) => [w.kind, w.meta, w.url, w.action]), [
    ['open', 'handed off, but the hand-off has no link to open the pull request', null, null],
    ['install', 'no runbook step named in the hand-off; when installed, post your report starting with "Installed" (or "Install failed" if it didn\'t work) on link-pilot#905', null, null]
  ])
})

test('two installs for the same runbook file: one row naming both issues', () => {
  const inp = waitingInput([])
  inp.snapshot.repos[1].installs = [install(runbook, { number: 904, url: 'u4', mergedAt: ago(90) }), install(`${runbook.split('#')[0]}#step-4`, { number: 905, title: 'Newer install' })]
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting.map((w) => [w.title, w.meta, w.url]), [[
    'Desktop session: install link-pilot#905 and link-pilot#904 by hand — Newer install',
    'install it on the VM, then post your report starting with "Installed" (or "Install failed" if it didn\'t work) on link-pilot#905 and link-pilot#904',
    `${runbook.split('#')[0]}#step-4`
  ]])
  assert.deepEqual(f.held, [])
})

test('what has to wait is under the Secretary, in the owner feed only', () => {
  const inp = waitingInput([
    conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, compare, blockedBy: [{ fullName: 'vanoorschot-dev/webserver', number: 940 }] })
  ])
  inp.snapshot.repos[1].installs = [
    install(runbook, { number: 904, url: 'u4', mergedAt: ago(90) }),
    install('https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/other.md', { number: 905, url: 'u5' })
  ]
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting.map((w) => w.title), ['Desktop session: install link-pilot#904 by hand — Example install'])
  // longest waiting first
  assert.deepEqual(f.held, [
    { text: 'open the pull request for link-pilot#901: blocked by webserver#940', at: ago(50), url: 'u901' },
    { text: 'install link-pilot#905: waits for link-pilot#904 to be installed first', at: ago(25), url: 'u5' }
  ])
  assert.equal(f.stats.waiting, 1)
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.held, [])
  assert.equal(pub.stats.waiting, 1)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|webserver|blocked|installed first/)
})

test("a hand-off's current step: its own words, its link, and which step it is", () => {
  const prStep = 'https://github.com/SebastiaanvanOorschot/HobbyHub/pull/913'
  const steps = { count: 3, current: { number: 2, text: 'Merge HobbyHub#913 first', url: prStep } }
  const inp = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, compare, steps })])
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [
    { kind: 'step', title: 'Merge HobbyHub#913 first', meta: 'step 2 of 3 in the hand-off on link-pilot#901 — Make a PR', at: ago(50), url: prStep, action: 'Open' }
  ])
  assert.equal(f.stats.waiting, 1)
  // a step without a safe link: its words, no button
  const bare = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps: { count: 1, current: { number: 1, text: 'Look at the page', url: null } } })])
  assert.deepEqual(buildFeed('owner', bare).waiting.map((w) => [w.title, w.url, w.action]), [['Look at the page', null, null]])
  // held: under the Secretary
  const held = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps, blockedBy: [{ fullName: 'vanoorschot-dev/link-pilot', number: 940 }] })])
  assert.deepEqual(buildFeed('owner', held).held.map((h) => h.text), ['step 2 of 3 on link-pilot#901: blocked by link-pilot#940'])
  const closed = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps: { count: 3, current: { ...steps.current, waitsFor: 'closed without merging' } } })])
  assert.deepEqual(buildFeed('owner', closed).waiting, [])
  assert.deepEqual(buildFeed('owner', closed).held.map((h) => h.text), ['step 2 of 3 on link-pilot#901: closed without merging'])
  assert.deepEqual(buildFeed('public', closed).held, [])

  // The public feed only counts: no step text, no links.
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.waiting, [])
  assert.deepEqual(pub.held, [])
  assert.equal(pub.stats.waiting, 1)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /HobbyHub#913|pull\/913|Merge HobbyHub|step 2|link-pilot/)
})

test('a step with a "Look first" picture has it as a second link, in the owner feed only', () => {
  const prStep = 'https://github.com/vanoorschot-dev/HobbyHub/pull/913'
  const look = 'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/123456/artifacts/7890'
  const steps = { count: 2, current: { number: 1, text: 'Merge HobbyHub#913', url: prStep, waitsFor: null, lookFirst: look } }
  const inp = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps })])
  assert.deepEqual(buildFeed('owner', inp).waiting, [
    { kind: 'step', title: 'Merge HobbyHub#913', meta: 'step 1 of 2 in the hand-off on link-pilot#901 — Make a PR', at: ago(50), url: prStep, action: 'Open', lookFirst: look }
  ])
  // a step without one has no such field
  const plain = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps: { ...steps, current: { ...steps.current, lookFirst: undefined } } })])
  assert.equal('lookFirst' in buildFeed('owner', plain).waiting[0], false)
  // held: the Secretary's list has no picture either
  const held = waitingInput([conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, steps, blockedBy: [{ fullName: 'vanoorschot-dev/link-pilot', number: 940 }] })])
  assert.doesNotMatch(JSON.stringify(buildFeed('owner', held)), /artifacts/)

  const pub = buildFeed('public', inp)
  assert.equal(keysDeep(pub).includes('lookFirst'), false)
  assert.doesNotMatch(JSON.stringify(pub), /artifacts|actions\/runs/)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
})

test('a green draft says to mark it ready first', () => {
  const f = buildFeed('owner', waitingInput([conversation({ kind: 'pr', number: 904, title: 'Fix it', draft: true, closes: ['vanoorschot-dev/link-pilot#903'], gate: gate('success') })]))
  assert.equal(f.waiting[0].meta, 'review-gate green · check the verdicts on link-pilot#903 first · a draft: click Ready for review, then merge')
})

test('a green pull request without a closing reference: the verdicts are on the pull request', () => {
  const f = buildFeed('owner', waitingInput([conversation({ kind: 'pr', number: 904, title: 'Fix it', gate: gate('success') })]))
  assert.equal(f.waiting[0].meta, 'review-gate green · check the verdicts on the pull request first')
  // an issue in its own repo keeps the repo's name as written
  const own = buildFeed('owner', waitingInput([], [conversation({ kind: 'pr', number: 8, closes: ['sebastiaanvanoorschot/hobbyhub#7'], gate: gate('success') })]))
  assert.equal(own.waiting[0].meta, 'review-gate green · check the verdicts on HobbyHub#7 first')
})

test("a red gate is the Secretary's to fix, in the owner feed only", () => {
  const inp = waitingInput([
    conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, compare }),
    conversation({ kind: 'pr', number: 904, title: 'Fix it', url: 'u4', createdAt: ago(20), head: 'vanoorschot-assistant:b1', bySecretary: true, gate: gate('failure', 'no Closes #N in the pull request description') })
  ])
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [])
  assert.equal(f.stats.waiting, 0)
  assert.deepEqual(f.fixing, [{ text: 'fixing PR link-pilot#904: no Closes #N in the pull request description', at: ago(20), url: 'u4' }])
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.fixing, [])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|#904|Closes/)
})

test('without the gate: the merge row sends him to the verdicts on the card, in the owner feed only', () => {
  const sha = `b1c2d3e${'0'.repeat(33)}`
  // the hand-off on a private issue names, on its "Merge here:" line, the
  // pull request of a public repo of the org where the gate doesn't run
  const issue = conversation({ number: 901, title: 'Make a PR', labelled: true, labelAt: ago(50), handedOff: true, botFirstLine: handOff, reviewedSha: sha, mergeHere: 'vanoorschot-dev/agent-desk#12' })
  const pr = (over = {}) => conversation({ kind: 'pr', number: 12, title: 'Fix the feed', url: 'u12', createdAt: ago(20), head: 'vanoorschot-assistant:feed', headSha: sha, gated: false, bySecretary: true, ...over })
  const deskInput = (pull) => {
    const inp = waitingInput([issue])
    inp.snapshot.repos.push(repoResult({ fullName: 'vanoorschot-dev/agent-desk', private: false, conversations: [pull] }))
    return inp
  }
  const inp = deskInput(pr())
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [
    // the first 7 characters of the reviewed commit, to compare before merging
    { kind: 'merge', title: 'Merge PR agent-desk#12 — Fix the feed', meta: 'agent-desk has no review gate · check the verdicts on link-pilot#901 first · merge only if the newest commit is b1c2d3e', at: ago(20), url: 'u12', action: 'Merge' }
  ])
  assert.deepEqual(f.fixing, [])
  assert.equal(f.stats.waiting, 1)
  const draft = buildFeed('owner', deskInput(pr({ draft: true })))
  assert.equal(draft.waiting[0].meta, 'agent-desk has no review gate · check the verdicts on link-pilot#901 first · merge only if the newest commit is b1c2d3e · a draft: click Ready for review, then merge')
  // another head commit: held under the Secretary, with the reason
  const moved = buildFeed('owner', deskInput(pr({ headSha: 'c'.repeat(40) })))
  assert.deepEqual(moved.waiting, [])
  assert.deepEqual(moved.held, [{ text: 'merge PR agent-desk#12: its head commit is not the one reviewed', at: ago(20), url: 'u12' }])

  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.waiting, [])
  assert.deepEqual(pub.held, [])
  assert.deepEqual(pub.fixing, [])
  assert.equal(pub.stats.waiting, 1)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|#901|Make a PR|verdicts|review gate|b1c2d3e/)
})

test("a hand-off the desk can't place: a row to look at the card, in the owner feed only", () => {
  const inp = waitingInput([conversation({ number: 901, title: 'Make a PR', url: 'u901', labelled: true, labelAt: ago(50), handedOff: true, botFirstLine: handOff, botCommentUrl: 'c1' })])
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [
    { kind: 'card', title: "Look at link-pilot#901: handed off, but the desk can't tell your step", meta: 'Make a PR', at: ago(50), url: 'u901', action: 'Card' }
  ])
  assert.equal(f.stats.waiting, 1)
  assert.equal(agent(f, 'me').status, '1 waiting')
  // its card In progress: held under the Secretary
  inp.snapshot.board = { cards: [], inProgress: ['vanoorschot-dev/link-pilot#901'] }
  assert.deepEqual(buildFeed('owner', inp).held.map((h) => h.text), ['look at link-pilot#901: the Secretary is still working on it (card In progress)'])
  inp.snapshot.board = null

  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.waiting, [])
  assert.deepEqual(pub.held, [])
  assert.equal(pub.stats.waiting, 1)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /"card"|Look at|link-pilot|#901|Make a PR|u901/)
})

test('a hand-off link to a private repo in a public repo issue stays out of the public feed', () => {
  // The hand-off on a public repo's issue points to a private repo's compare
  // page (readRepo would not believe it there, but the feed may not rely on that).
  const leaky = { url: 'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1?quick_pull=1&title=Example+task&body=Closes+%23901', head: 'vanoorschot-assistant:b1' }
  const inp = waitingInput([], [conversation({ number: 7, title: 'Example task', labelled: true, labelAt: ago(30), handedOff: true, botFirstLine: handOff, compare: leaky })])
  const f = buildFeed('owner', inp)
  assert.equal(f.waiting[0].url, leaky.url)
  const pub = buildFeed('public', inp)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|compare|quick_pull/)
  assert.equal(pub.stats.waiting, 1)
})

test('an open pull request without the label is not shown', () => {
  const f = buildFeed('owner', waitingInput([conversation({ kind: 'pr', number: 963, createdAt: ago(10) })]))
  assert.deepEqual(f.waiting, [])
  assert.equal(f.stats.waiting, 0)
})

test('an answer by Sebastiaan after the label: not shown, the Secretary is queued', () => {
  // He answered on #952 at 01:07 Amsterdam time, after the label.
  const answeredAt = '2026-12-16T00:07:00.000Z'
  const inp = waitingInput([
    conversation({ number: 952, labelled: true, labelAt: '2026-12-15T23:00:00.000Z', ownerAnsweredAt: answeredAt }),
    conversation({ kind: 'pr', number: 963, createdAt: '2026-12-15T22:00:00.000Z', closes: ['vanoorschot-dev/link-pilot#952'], gate: gate('success') })
  ])
  // The doorbell run of the day before went stale: queued wins over stale.
  inp.agents = agentsAfter([rang(ago(60 * 12))])
  const f = buildFeed('owner', inp)
  assert.deepEqual(f.waiting, [])
  assert.equal(f.stats.waiting, 0)
  const secretary = agent(f, 'assistant')
  // a state the page already knows; the queue is in the status line
  assert.equal(secretary.state, 'idle')
  assert.equal(secretary.since, answeredAt)
  assert.equal(secretary.status, 'queued: your comment on link-pilot#952 (01:07), starts at the next doorbell run')

  const pub = buildFeed('public', inp)
  assert.equal(agent(pub, 'assistant').status, 'queued: an answer from Sebastiaan, starts at the next doorbell run')
  // when he answered is owner-only too
  assert.equal(agent(pub, 'assistant').since, null)
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub), /link-pilot|#952/)
})

test('an issue together with its pull request is one line', () => {
  const inp = waitingInput(
    [conversation({ number: 951, title: 'Example task', labelled: true, labelAt: ago(90), handedOff: true })],
    [conversation({ kind: 'pr', number: 8, title: 'Example fix', url: 'u8', createdAt: ago(20), closes: ['vanoorschot-dev/link-pilot#951'], gate: gate('success') })]
  )
  const f = buildFeed('owner', inp)
  assert.equal(f.waiting.length, 1)
  assert.equal(f.waiting[0].title, 'Merge PR HobbyHub#8 — Example fix')
  assert.equal(f.waiting[0].meta, 'review-gate green · check the verdicts on link-pilot#951 first · closes link-pilot#951')
})

test('a pull request that closes two waiting issues names both', () => {
  const f = buildFeed('owner', waitingInput([
    conversation({ number: 951, labelled: true, labelAt: ago(90) }),
    conversation({ number: 952, labelled: true, labelAt: ago(80) }),
    conversation({ kind: 'pr', number: 908, title: 'Both', url: 'u8', createdAt: ago(20), closes: ['vanoorschot-dev/link-pilot#951', 'vanoorschot-dev/link-pilot#952'], gate: gate('success') })
  ]))
  assert.equal(f.waiting.length, 1)
  // the gate reads the first closing reference: its issue has the verdicts
  assert.equal(f.waiting[0].meta, 'review-gate green · check the verdicts on link-pilot#951 first · closes link-pilot#951, link-pilot#952')
})

test('more than five waiting items: the feed says how many are not shown', () => {
  const many = Array.from({ length: 7 }, (_, i) => conversation({ number: 901 + i, labelled: true, labelAt: ago(70 - i) }))
  const f = buildFeed('owner', waitingInput(many))
  assert.equal(f.waiting.length, 5)
  assert.equal(f.waitingNotShown, 2)
  assert.equal(f.stats.waiting, 7)
  // longest waiting first
  assert.equal(f.waiting[0].at, ago(70))
})

test('recent agent events hide private repos in the public feed', () => {
  const inp = input({
    agents: agentsAfter([
      { at: ago(5), repo: 'vanoorschot-dev/link-pilot' },
      { kind: 'subagent_start', agentType: 'worker', at: ago(4), repo: 'SebastiaanvanOorschot/HobbyHub' },
      { kind: 'subagent_start', agentType: 'reviewer', at: ago(3), repo: 'link-pilot' },
      { kind: 'doorbell_rang', session: null, at: ago(2) }
    ])
  })
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.recent, [
    { at: ago(2), who: 'doorbell', text: 'rang: work on GitHub' },
    { at: ago(3), who: 'reviewer', text: 'started reviewing in a private repo' },
    { at: ago(4), who: 'worker', text: 'started working in HobbyHub' },
    { at: ago(5), who: 'assistant', text: 'started a session in a private repo' }
  ])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub.recent), /link-pilot/)

  const own = buildFeed('owner', inp)
  assert.equal(own.recent[1].text, 'started reviewing in link-pilot')
  assert.equal(own.recent[3].text, 'started a session in link-pilot')
})

test('plan limits in the owner feed, until a window resets', () => {
  const limits = { fiveHour: { usedPct: 23.5, resetsAt: ago(-60) }, sevenDay: { usedPct: 61, resetsAt: ago(1) } }
  const f = buildFeed('owner', input({ agents: agentsAfter([{ kind: 'limits', session: null, at: ago(2), data: limits }]) }))
  assert.deepEqual(f.usage.limits, { fiveHour: limits.fiveHour, sevenDay: null, asOf: ago(2) })
  assert.deepEqual(buildFeed('owner', input({ agents: undefined })).usage.limits, { fiveHour: null, sevenDay: null, asOf: null })
})

test('the public feed has no usage at any depth, also when tokens and limits are known', () => {
  const limits = { fiveHour: { usedPct: 23.5, resetsAt: ago(-60) }, sevenDay: { usedPct: 61, resetsAt: ago(-600) } }
  const f = buildFeed('public', input({ agents: agentsAfter([{ kind: 'limits', session: null, at: ago(2), data: limits }]) }))
  for (const feed of [f, startingFeed(NOW), buildFeed('public', { snapshot: null, usage: null, health: null, now: NOW })]) {
    assert.equal(keysDeep(feed).includes('usage'), false)
  }
  const text = JSON.stringify(f)
  assert.doesNotMatch(text, /usedPct|resetsAt|fiveHour|sevenDay|asOf|tokens|2026-12-15/)
  assert.equal(text.includes(ago(-60)), false)
})

test('the sessions count in the flow stays public: it shows activity, not usage', () => {
  for (const viewer of ['owner', 'public']) {
    assert.equal(buildFeed(viewer, input()).map.pillar.sessions, 3)
  }
})

test('the owner feed has usage: tokens per day, the 14-day totals and the limits', () => {
  const f = buildFeed('owner', input())
  assert.deepEqual(f.usage.days, [
    { date: '2026-12-15', tokens: 1000 },
    { date: '2026-12-16', tokens: 3000 }
  ])
  assert.equal(f.usage.sessions, 3)
  assert.equal(f.usage.tokens, 4000)
  assert.deepEqual(Object.keys(f.usage.limits), ['fiveHour', 'sevenDay', 'asOf'])
})

test('unknown usage is said, not guessed', () => {
  const f = buildFeed('owner', input({ usage: usageReport({ repos: [{ repo: 'mystery', tokens: 5 }] }) }))
  assert.equal(f.usage.tokens, 4000)
  assert.equal(f.usage.tokensScope, 'sessions on the agent VM only')
  // by repo is left out, in a shape the page already draws
  assert.deepEqual(f.usage.split, [])
  assert.equal(f.usage.splitLabel, 'by repo: not known yet')
  const none = buildFeed('public', { snapshot: null, usage: null, health: null, now: NOW })
  assert.equal(none.stats.uptime30d, null)
})

// --- the VM 100 update state ---------------------------------------------------

const REQUEST = 'a'.repeat(40)
const INSTALLED = 'b'.repeat(40)
// The store's view of a believed state, checked at 12:59 in Amsterdam.
const vmView = (over = {}) => ({ state: 'waiting', mode: 'install', requestCommit: REQUEST, installedCommit: INSTALLED, reason: null, checkedAt: ago(1), ...over })
const vmBlock = (view) => buildFeed('owner', input({ vmUpdate: view, timeZone: 'Europe/Amsterdam' })).vmUpdate
const lookAndText = (view) => {
  const b = vmBlock(view)
  return [b.look, b.marker, b.text]
}

test('the update state block: each state its look and text', () => {
  const waitingText = 'A VM 100 update waits for your passkey: check the code and the commit list in the message before you approve · request aaaaaaa'
  assert.deepEqual(lookAndText(vmView({ state: 'idle', mode: null, requestCommit: null })), ['quiet', null, 'VM 100 update: nothing waiting'])
  assert.deepEqual(lookAndText(vmView()), ['amber', null, waitingText])
  assert.deepEqual(lookAndText(vmView({ state: 'installing' })), ['neutral', null, 'VM 100 update: installing'])
  assert.deepEqual(lookAndText(vmView({ state: 'installed', installedCommit: REQUEST })), ['quiet', null, 'VM 100 update: installed aaaaaaa (checked 12:59)'])
  assert.deepEqual(lookAndText(vmView({ state: 'failed', reason: 'check_failed' })), ['red', null, 'VM 100 update failed: the checks failed'])
  assert.deepEqual(lookAndText(vmView({ state: 'put_back', reason: 'master_changed' })), ['red', null, 'VM 100 update put back: master changed in the meantime'])
  assert.deepEqual(lookAndText(vmView({ state: 'cancelled', reason: 'expired' })), ['quiet', null, 'VM 100 update cancelled: the request expired (checked 12:59)'])
  assert.deepEqual(lookAndText(vmView({ state: 'failed' })), ['red', null, 'VM 100 update failed: no reason given'])
  assert.deepEqual(vmBlock(vmView()), {
    state: 'waiting',
    mode: 'install',
    requestShort: 'aaaaaaa',
    installedShort: 'bbbbbbb',
    reason: null,
    checkedAt: ago(1),
    look: 'amber',
    marker: null,
    text: waitingText
  })
})

test('every reason has a few words of its own', () => {
  const reasons = ['check_failed', 'check_not_started', 'answer_refused', 'expired', 'master_changed', 'unreachable', 'other']
  const texts = reasons.map((reason) => vmBlock(vmView({ state: 'failed', reason })).text)
  assert.equal(new Set(texts).size, reasons.length)
  for (const text of texts) assert.doesNotMatch(text, /no reason given|_/)
})

test('a waiting test or dry run is marked and never looks like an install', () => {
  for (const [mode, marker, start] of [['test', 'test', 'TEST · A VM 100 test run (not an install) waits'], ['dry-run', 'dry run', 'DRY RUN · A VM 100 dry run (not an install) waits']]) {
    const [look, shownMarker, text] = lookAndText(vmView({ mode }))
    assert.equal(look, 'amber')
    assert.equal(shownMarker, marker)
    assert.ok(text.startsWith(start), text)
    assert.doesNotMatch(text, /A VM 100 update waits/)
    // its other states say so too
    assert.ok(vmBlock(vmView({ mode, state: 'installed' })).text.startsWith(`${marker.toUpperCase()} · `))
  }
})

test('an unknown state says only that, and never installed', () => {
  const unknown = { state: 'unknown', mode: null, requestCommit: null, installedCommit: null, reason: null, checkedAt: null }
  assert.deepEqual(vmBlock(unknown), { state: 'unknown', mode: null, requestShort: null, installedShort: null, reason: null, checkedAt: null, look: 'grey', marker: null, text: 'VM 100 update: state unknown' })
  // and so is a feed built without any state
  const none = buildFeed('owner', input()).vmUpdate
  assert.equal(none.state, 'unknown')
  assert.doesNotMatch(none.text, /installed/)
})

test('the public feed has nothing of the update state, not even an empty field', () => {
  for (const view of [vmView(), vmView({ state: 'failed', reason: 'unreachable' }), vmView({ state: 'unknown' })]) {
    const pub = buildFeed('public', input({ vmUpdate: view }))
    assert.equal(keysDeep(pub).includes('vmUpdate'), false)
    assert.doesNotMatch(JSON.stringify(pub), /VM 100|passkey|aaaaaaa|bbbbbbb/)
  }
  assert.equal(keysDeep(startingFeed(NOW)).includes('vmUpdate'), false)
})

// An install item the updater may do, merged as `MERGE`, in link-pilot#905.
const MERGE = 'c'.repeat(40)
const updaterInput = (over = {}) => {
  const inp = waitingInput([])
  inp.snapshot.repos[1].installs = [install(runbook, { updater: { mergeCommit: MERGE } })]
  return { ...inp, vmUpdate: vmView({ state: 'installed' }), ...over }
}
const installRow = (f) => f.waiting.find((w) => w.kind === 'install') ?? null
const HAND_TITLE = 'Desktop session: install link-pilot#905 by hand — Example install'
const recordedDone = (fullName, item) => fullName === 'vanoorschot-dev/link-pilot' && item.number === 905

test('an install recorded as done through the updater leaves its row, whatever the live state', () => {
  for (const vmUpdate of [vmView({ state: 'installed' }), vmView({ state: 'unknown' })]) {
    const inp = updaterInput({ vmUpdate, isUpdaterDone: recordedDone })
    const f = buildFeed('owner', inp)
    assert.equal(installRow(f), null)
    assert.equal(f.stats.waiting, 0)
    assert.equal(buildFeed('public', inp).stats.waiting, 0)
  }
})

test('the public count comes from the records only, never from the live state', () => {
  const live = updaterInput({ updaterWaits: new Map([[MERGE, 'passkey']]) })
  const unknown = updaterInput({ vmUpdate: vmView({ state: 'unknown' }), updaterWaits: new Map() })
  assert.equal(buildFeed('public', live).stats.waiting, buildFeed('public', unknown).stats.waiting)
  assert.equal(buildFeed('public', live).stats.waiting, 1)
})

test('an install the updater has not done yet waits for his passkey, without a button', () => {
  const f = buildFeed('owner', updaterInput({ updaterWaits: new Map([[MERGE, 'passkey']]) }))
  assert.deepEqual(installRow(f), {
    kind: 'install',
    title: 'VM 100 updater: install link-pilot#905 — Example install',
    meta: 'goes through the VM 100 updater: it waits for your passkey approval in its message; the row leaves once the updater reports it installed',
    url: null,
    action: null,
    at: ago(25)
  })
  assert.equal(f.stats.waiting, 1)
})

test('a version the updater put back is not asked again: the row sends him to the runbook', () => {
  const f = buildFeed('owner', updaterInput({ vmUpdate: vmView({ state: 'put_back', reason: 'check_failed' }), updaterWaits: new Map([[MERGE, 'put_back']]) }))
  assert.deepEqual(installRow(f), {
    kind: 'install',
    title: 'VM 100 updater: install link-pilot#905 — Example install',
    meta: 'the VM 100 updater put this version back and will not ask for it again; see the runbook',
    url: runbook,
    action: 'Runbook',
    at: ago(25)
  })
  assert.doesNotMatch(installRow(f).meta, /passkey/)
})

test('without an answer from the collector (unknown state, compare not answered) the row is by hand', () => {
  const cases = [
    updaterInput({ vmUpdate: { ...vmView(), state: 'unknown' } }),
    updaterInput({ updaterWaits: new Map() }),
    // an item that may not go through the updater, even with an answer
    { ...updaterInput({ updaterWaits: new Map([[MERGE, 'passkey']]) }), snapshot: waitingInput([]).snapshot },
    // the public feed never takes the live answers
    updaterInput({ updaterWaits: new Map([[MERGE, 'passkey']]) })
  ]
  cases[2].snapshot.repos[1].installs = [install(runbook, { updater: null })]
  for (const inp of cases.slice(0, 3)) {
    const row = installRow(buildFeed('owner', inp))
    assert.equal(row.title, HAND_TITLE)
    assert.match(row.meta, /post your report starting with "Installed"/)
    assert.equal(row.action, 'Runbook')
  }
  assert.equal(buildFeed('public', cases[3]).stats.waiting, 1)
})

test('one row for an updater item and a hand item of the same runbook is by hand', () => {
  const inp = updaterInput({ updaterWaits: new Map([[MERGE, 'passkey']]) })
  inp.snapshot.repos[1].installs.push(install(runbook, { number: 904, url: 'u4', mergedAt: ago(90) }))
  assert.equal(installRow(buildFeed('owner', inp)).title, 'Desktop session: install link-pilot#905 and link-pilot#904 by hand — Example install')
})

test('time since', () => {
  assert.equal(since(null, NOW), '')
  assert.equal(since(ago(0.2), NOW), 'just now')
  assert.equal(since(ago(8), NOW), '8 min')
  assert.equal(since(ago(180), NOW), '3 h')
  assert.equal(since(ago(60 * 24 * 3), NOW), '3 days')
})
