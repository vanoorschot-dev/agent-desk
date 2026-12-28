import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closedBy, commitContains, compareLinkIn, createGitHub, describeEvent, installByUpdaterIn, lookFirstIn, openLinkIn, readRepo, readThread, roleOf, runbookIn, stepLink, stepsIn } from '../src/github.js'
import { createEventStore } from '../src/events.js'
import { assertNoPrivateNames, buildFeed } from '../src/feed.js'
import { nextSteps } from '../src/waiting.js'
import { NOW, ago, repoResult, testConfig } from './helpers.js'

const cfg = testConfig({ githubTokens: { 'vanoorschot-dev': 'tok-org' } })
const BOT = cfg.assistantLogin
const priv = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
const pub = { fullName: 'SebastiaanvanOorschot/HobbyHub', owner: 'SebastiaanvanOorschot', name: 'HobbyHub', private: false }
// The issue a steps block's hand-off is on.
const ON_905 = { repo: priv, number: 905 }

test('roles', () => {
  assert.equal(roleOf('vanoorschot-assistant', cfg), 'assistant')
  assert.equal(roleOf('vanoorschot-assistant', cfg, { review: true }), 'reviewer')
  assert.equal(roleOf('SebastiaanvanOorschot', cfg), 'me')
  assert.equal(roleOf('SebastiaanvanOorschot', cfg, { paCommit: true }), 'pa')
  assert.equal(roleOf('github-actions[bot]', cfg), 'builder')
  assert.equal(roleOf('sonarqubecloud[bot]', cfg), null)
  assert.equal(roleOf('stranger', cfg), null)
  assert.equal(roleOf(undefined, cfg), null)
})

test('events become lines, hidden for private repos', () => {
  const ev = (type, payload, login = 'vanoorschot-assistant') => ({ type, payload, actor: { login }, created_at: ago(5) })
  const push = describeEvent(ev('PushEvent', { size: 3, ref: 'refs/heads/fix', head: 'h1' }), priv, cfg, new Set())
  assert.equal(push.text, 'pushed 3 commits to link-pilot/fix')
  assert.equal(push.publicText, 'pushed 3 commits · private repo')
  assert.equal(push.role, 'assistant')

  const paPush = describeEvent(ev('PushEvent', { size: 1, ref: 'refs/heads/x', head: 'pa1' }, 'SebastiaanvanOorschot'), pub, cfg, new Set(['pa1']))
  assert.equal(paPush.role, 'pa')
  assert.equal(paPush.publicText, 'pushed 1 commit to HobbyHub/x')
  assert.equal(paPush.publicPlain, 'pushed 1 commit to HobbyHub')
  assert.equal(push.publicPlain, 'pushed 3 commits · private repo')

  const opened = describeEvent(ev('PullRequestEvent', { action: 'opened', pull_request: { number: 2, title: 'Agent desk', head: { sha: 'z' } } }, 'SebastiaanvanOorschot'), pub, cfg, new Set())
  assert.equal(opened.text, 'opened HobbyHub#2 — Agent desk')
  assert.equal(opened.publicPlain, 'opened HobbyHub#2')
  assert.equal(opened.role, 'me')

  const merged = describeEvent(ev('PullRequestEvent', { action: 'closed', pull_request: { number: 7, merged: true, title: 'T' } }, 'SebastiaanvanOorschot'), priv, cfg, new Set())
  assert.equal(merged.publicText, 'merged a PR · private repo')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'closed', pull_request: { merged: false } }), priv, cfg, new Set()), null)
  // the trimmed payload: no title, action 'merged'; the PR list fills in
  const prs = new Map([[11, { title: 'From the list', mergedAt: ago(1) }], [12, { title: 'Fork PR', headOwner: 'vanoorschot-assistant' }], [13, { title: 'PA PR', byPa: true }]])
  const trimmed = describeEvent(ev('PullRequestEvent', { action: 'merged', number: 11, pull_request: { number: 11 } }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs)
  assert.equal(trimmed.text, 'merged HobbyHub#11 — From the list')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 12 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).role, 'assistant')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 13 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).role, 'pa')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 14 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).text, 'opened HobbyHub#14')

  const approved = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'APPROVED' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(approved.role, 'reviewer')
  assert.equal(approved.text, 'approved link-pilot#7')
  const changes = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'changes_requested' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(changes.text, 'asked for changes on link-pilot#7')
  const commented = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'commented' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(commented.text, 'reviewed link-pilot#7')

  assert.equal(describeEvent(ev('IssuesEvent', { action: 'opened', issue: { number: 3, title: 'Do it' } }), priv, cfg, new Set()).text, 'created link-pilot#3 — Do it')
  assert.equal(describeEvent(ev('IssuesEvent', { action: 'closed', issue: { number: 3 } }), priv, cfg, new Set()).publicText, 'closed a task · private repo')
  assert.equal(describeEvent(ev('IssuesEvent', { action: 'labeled', issue: { number: 3 } }), priv, cfg, new Set()), null)
  assert.equal(describeEvent(ev('IssueCommentEvent', { issue: { number: 3 } }), priv, cfg, new Set()).text, 'commented on link-pilot#3')
  assert.equal(describeEvent(ev('WatchEvent', {}), pub, cfg, new Set()), null)
  assert.equal(describeEvent(ev('IssueCommentEvent', { issue: { number: 3 } }, 'stranger'), pub, cfg, new Set()), null)
})

test('a pull request line shows the current title; the payload title only to the owner', () => {
  const ev = (payload) => ({ type: 'PullRequestEvent', payload, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const prs = new Map([[4, { title: 'Example title', author: 'vanoorschot-assistant' }]])
  const renamed = describeEvent(ev({ action: 'opened', pull_request: { number: 4, title: 'Example title (assistant#901)' } }), pub, cfg, new Set(), prs)
  assert.equal(renamed.publicText, 'opened HobbyHub#4 — Example title')
  assert.equal(renamed.text, 'opened HobbyHub#4 — Example title')
  const unknown = describeEvent(ev({ action: 'opened', pull_request: { number: 5, title: 'Only in the payload' } }), pub, cfg, new Set(), prs)
  assert.equal(unknown.text, 'opened HobbyHub#5 — Only in the payload')
  assert.equal(unknown.publicText, 'opened HobbyHub#5')
})

test("someone else's title is never in a public line, also when Sebastiaan merged it", () => {
  const ev = (payload, login) => ({ type: payload.issue ? 'IssuesEvent' : 'PullRequestEvent', payload, actor: { login }, created_at: ago(5) })
  const prs = new Map([[4, { title: 'A stranger title', author: 'stranger', mergedAt: ago(5) }]])
  const merged = describeEvent(ev({ action: 'merged', number: 4 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs)
  assert.equal(merged.text, 'merged HobbyHub#4 — A stranger title')
  assert.equal(merged.publicText, 'merged HobbyHub#4 — a pull request from someone else')
  assert.equal(merged.role, 'me')
  // an issue the builder opened: not the bot's or Sebastiaan's words either
  const opened = describeEvent(ev({ action: 'opened', issue: { number: 8 } }, 'github-actions[bot]'), pub, cfg, new Set(), new Map(), new Map([[8, 'A workflow title']]))
  assert.equal(opened.text, 'created HobbyHub#8 — A workflow title')
  assert.equal(opened.publicText, 'created HobbyHub#8 — an issue from someone else')
})

test('an opened issue shows the current title; the payload title only to the owner', () => {
  const ev = (issue) => ({ type: 'IssuesEvent', payload: { action: 'opened', issue }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const issueTitles = new Map([[8, 'Follow-up']])
  const renamed = describeEvent(ev({ number: 8, title: 'Follow-up (assistant#901)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(renamed.publicText, 'created HobbyHub#8 — Follow-up')
  assert.equal(renamed.text, 'created HobbyHub#8 — Follow-up')
  const unknown = describeEvent(ev({ number: 6, title: 'Follow-up (assistant#901)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(unknown.publicText, 'created HobbyHub#6')
  assert.equal(unknown.text, 'created HobbyHub#6 — Follow-up (assistant#901)')
  assert.equal(describeEvent(ev({ number: 7 }), pub, cfg, new Set()).text, 'created HobbyHub#7')
})

test('a renamed pull request or issue no longer stops the public feed', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, []],
    [`${base}/events`, [
      { type: 'PullRequestEvent', payload: { action: 'opened', pull_request: { number: 4, title: 'Example title (assistant#901)' } }, actor: { login: 'vanoorschot-assistant' }, created_at: ago(5) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 8, title: 'Follow-up (assistant#901)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(6) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 6, title: 'Older (assistant#901)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(7) }
    ]],
    [`${base}/pulls`, [{ number: 4, state: 'closed', title: 'Example title', user: { login: 'vanoorschot-assistant' } }]],
    [`${base}/issues`, [{ number: 8, state: 'closed', closed_at: ago(3), title: 'Follow-up' }, { number: 4, pull_request: {}, state: 'closed', title: 'Example title' }]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const pubResult = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  const snapshot = { repos: [pubResult, repoResult({ fullName: 'vanoorschot-dev/assistant', private: true })] }
  const feed = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(feed, snapshot))
  assert.deepEqual(feed.activity.map((a) => a.text), ['opened HobbyHub#4 — Example title', 'created HobbyHub#8 — Follow-up', 'created HobbyHub#6'])
})

test('a pull request missing from the list: its old payload title only in the owner feed', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([
    [`${base}/events`, [{ type: 'PullRequestEvent', payload: { action: 'opened', pull_request: { number: 14, title: 'Old title (assistant#901)' } }, actor: { login: 'vanoorschot-assistant' }, created_at: ago(5) }]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const pubResult = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  const snapshot = { repos: [pubResult, repoResult({ fullName: 'vanoorschot-dev/assistant', private: true })] }
  const pubFeed = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(pubFeed, snapshot))
  assert.equal(pubFeed.activity[0].text, 'opened HobbyHub#14')
  assert.equal(buildFeed('owner', { snapshot, usage: null, health: null, now: NOW }).activity[0].text, 'opened HobbyHub#14 — Old title (assistant#901)')
})

test('the client sends the owner token and reuses answers on 304', async () => {
  const calls = []
  const fetchImpl = async (url, { headers }) => {
    calls.push(headers)
    if (headers['If-None-Match']) return { status: 304, ok: false }
    return { status: 200, ok: true, json: async () => ({ n: 1 }), headers: { get: () => '"e1"' } }
  }
  const gh = createGitHub(cfg, { fetchImpl })
  assert.deepEqual(await gh.get('/repos/vanoorschot-dev/x', 'vanoorschot-dev'), { n: 1 })
  assert.deepEqual(await gh.get('/repos/vanoorschot-dev/x', 'vanoorschot-dev'), { n: 1 })
  assert.equal(calls[0].Authorization, 'Bearer tok-org')
  assert.equal(calls[1]['If-None-Match'], '"e1"')
  const noToken = createGitHub(cfg, { fetchImpl: async () => ({ ok: false, status: 403 }) })
  await assert.rejects(noToken.get('/x', 'other'), /403/)
})

// Answers by path prefix; the first match wins. The real getNewest reads the
// last page; here every list has one page.
function fakeGh(routes) {
  const get = async (path) => {
    for (const [prefix, data] of routes) if (path.startsWith(prefix)) return typeof data === 'function' ? data(path) : data
    throw new Error(`unexpected ${path}`)
  }
  return { get, getNewest: get, getAll: get }
}

test('reads a private repo: tasks, merged work, PA commits, the runner', async () => {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    [`${base}/pulls/907/commits`, [{ commit: { author: { email: 'noreply@anthropic.com' } } }]],
    [`${base}/pulls/906/commits`, () => { throw new Error('nope') }],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, [
      { number: 905, title: 'Question', html_url: 'u905', created_at: ago(300), labels: [{ name: 'needs-sebastiaan' }] }
    ]],
    [`${base}/issues?state=all&labels=needs-install`, []],
    [`${base}/issues/905/events`, [
      { event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(200) },
      { event: 'labeled', label: { name: 'other' }, created_at: ago(30) },
      { event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(40) }
    ]],
    [`${base}/issues/905/comments`, [
      { user: { login: 'vanoorschot-assistant' }, body: 'Ready: https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:fix-it.', html_url: 'c1', created_at: ago(45) },
      { user: { login: 'SebastiaanvanOorschot' }, body: 'ok', html_url: 'c2', created_at: ago(20) },
      { user: { login: 'vanoorschot-assistant' }, body: 'Started.', html_url: 'c3', created_at: ago(10) }
    ]],
    [`${base}/issues/`, []],
    [`${base}/pulls/909/reviews`, [{ user: { login: 'SebastiaanvanOorschot' }, submitted_at: ago(15) }, { user: { login: 'vanoorschot-assistant' }, submitted_at: ago(5) }]],
    [`${base}/pulls/`, () => []],
    [`${base}/events`, [{ type: 'PushEvent', payload: { size: 1, ref: 'refs/heads/a', head: 'pa1' }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(3) }]],
    [`${base}/pulls`, [
      { number: 909, state: 'open', title: 'Open one', html_url: 'u909', user: { login: 'vanoorschot-assistant' }, created_at: ago(50), updated_at: ago(2), draft: false, labels: [], body: 'Closes #905', head: { label: 'Vanoorschot-Assistant:fix-it' } },
      { number: 908, state: 'closed', merged_at: ago(60), title: 'Merged', user: { login: 'SebastiaanvanOorschot' } },
      { number: 907, state: 'open', title: 'PA work', html_url: 'u907', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(1), draft: true, labels: [], head: { sha: 'q', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 906, state: 'open', title: 'Broken lookup', html_url: 'u906', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(500), draft: true, labels: [], head: { sha: 'r', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 901, state: 'closed', merged_at: ago(60 * 24 * 30), title: 'Old' }
    ]],
    [`${base}/issues`, [
      { number: 905, state: 'open', title: 'Question', html_url: 'u905', user: { login: 'vanoorschot-assistant' }, updated_at: ago(10), labels: [{ name: 'needs-sebastiaan' }] },
      { number: 904, state: 'closed', closed_at: ago(100), title: 'Done' },
      { number: 909, pull_request: {}, state: 'open' }
    ]],
    [`${base}/commits`, [{ sha: 'pa1', commit: { author: { email: 'noreply@anthropic.com', date: ago(3) } } }, { sha: 'x', commit: { author: { email: 'me@x' } } }]],
    [`${base}/actions/runs`, { workflow_runs: [{ status: 'in_progress', updated_at: ago(1) }] }],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
  assert.equal(r.repo.private, true)
  assert.equal(r.activity[0].role, 'pa')
  assert.deepEqual(r.openTasks.map((t) => [t.kind, t.number, t.fromTeam]), [['pr', 907, true], ['pr', 909, true], ['issue', 905, true], ['pr', 906, true]])
  const conv = (n) => r.conversations.find((c) => c.number === n)
  assert.deepEqual(r.conversations.map((c) => [c.kind, c.number, c.labelled]), [['issue', 905, true], ['pr', 909, false], ['pr', 907, false], ['pr', 906, false]])
  assert.deepEqual(conv(905), {
    kind: 'issue',
    number: 905,
    title: 'Question',
    url: 'u905',
    createdAt: ago(300),
    draft: false,
    labelled: true,
    head: null,
    headSha: null,
    closes: [],
    // the newest time this label was set, not another label
    labelAt: ago(40),
    botCommentUrl: 'c3',
    // her newest comment is not the hand-off: a question, so no compare link
    botFirstLine: 'Started.',
    handedOff: false,
    compare: null,
    reviewedSha: null,
    mergeHere: null,
    // no hand-off: no steps, and what blocks it isn't read
    steps: null,
    blockedBy: [],
    gate: null,
    gated: false,
    ownerAnsweredAt: ago(20),
    fromTeam: false,
    bySecretary: false
  })
  assert.equal(conv(909).head, 'vanoorschot-assistant:fix-it')
  assert.equal(conv(909).fromTeam, true)
  assert.equal(conv(909).bySecretary, true)
  // without its head commit the gate can't be read
  assert.deepEqual(conv(909).gate, { state: 'missing', reason: 'head commit unknown' })
  // Sebastiaan's own pull request, from the org's repo
  assert.equal(conv(907).fromTeam, true)
  assert.equal(conv(907).bySecretary, false)
  assert.deepEqual(r.installs, [])
  assert.deepEqual(conv(909).closes, ['vanoorschot-dev/link-pilot#905'])
  assert.equal(conv(909).ownerAnsweredAt, ago(15))
  assert.equal(conv(909).labelAt, null)
  assert.equal(conv(907).draft, true)
  assert.equal(r.prs.get(907).byPa, true)
  assert.equal(r.prs.get(906).byPa, false)
  assert.equal(r.mergedPrs7d, 1)
  assert.equal(r.closedIssues7d, 1)
  assert.deepEqual(r.recentMerged.map((pr) => pr.number), [908])
  assert.equal(r.paLastAt, ago(3))
  assert.deepEqual(r.builder, { running: true, lastRunAt: ago(1) })
})

test('a compare link counts only from the org and for the same repo', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  const good = 'See https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:example-branch'
  assert.deepEqual(compareLinkIn(good, assistant, BOT), { url: good.slice(4), head: 'vanoorschot-assistant:example-branch' })
  // a stranger's fork, another repo of the org, plain http, no link at all
  assert.equal(compareLinkIn('https://github.com/stranger/assistant/compare/master...stranger:assistant:evil', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/webserver/compare/main...vanoorschot-assistant:webserver:x', assistant, BOT), null)
  assert.equal(compareLinkIn('http://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:x', assistant, BOT), null)
  assert.equal(compareLinkIn(null, assistant, BOT), null)
  // the short head form owner:branch, and a branch with a slash
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:b1', assistant, BOT).head, 'vanoorschot-assistant:b1')
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:feat/x', assistant, BOT).head, 'vanoorschot-assistant:feat/x')
})

test('a compare link with "." or ".." segments does not count: it could lead anywhere', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  // a browser makes these https://github.com/stranger/evil/pull/1 and https://github.com/stranger/x/compare/...
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/../../../../stranger/evil/pull/1', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/../../../stranger/x/compare/master...stranger:x:y', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/./x', assistant, BOT), null)
  // percent-encoded dots end the link before them; what is left is the plain branch
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/%2e%2e/%2e%2e/x', assistant, BOT).url, 'https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/')
})

test('getNewest reads the last page of a list through the Link header', async () => {
  const seen = []
  const page = (data, link = null) => ({ status: 200, ok: true, json: async () => data, headers: { get: (h) => ({ link, etag: null })[h] ?? null } })
  const fetchImpl = async (url) => {
    seen.push(url)
    if (url.endsWith('page=3')) return page([{ n: 3 }])
    return page([{ n: 1 }], '<https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=2>; rel="next", <https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=3>; rel="last"')
  }
  const gh = createGitHub(cfg, { fetchImpl })
  assert.deepEqual(await gh.getNewest('/repos/o/r/issues/1/events?per_page=100', 'o'), [{ n: 3 }])
  assert.deepEqual(seen, ['https://api.github.com/repos/o/r/issues/1/events?per_page=100', 'https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=3'])
  // one page: no Link header, the first answer is the newest
  const single = createGitHub(cfg, { fetchImpl: async () => page([{ n: 1 }]) })
  assert.deepEqual(await single.getNewest('/repos/o/r/issues/2/events', 'o'), [{ n: 1 }])
  // a Link to another host is not followed
  const elsewhere = createGitHub(cfg, { fetchImpl: async () => page([{ n: 1 }], '<https://evil.test/x?page=9>; rel="last"') })
  assert.deepEqual(await elsewhere.getNewest('/repos/o/r/issues/3/events', 'o'), [{ n: 1 }])
})

// One labelled issue #905 and one open pull request in link-pilot, with these
// comments and events, as readRepo reads them.
// `alsoLabelled`: more entries of the labelled list; `calls` collects every
// path read; `installs`: the list with the install label; `statuses`: what
// the list of a head commit's statuses answers; `config`: the desk's settings;
// `routes`: more answers, tried first.
async function readOneIssue({ comments = [], events = [], pulls = [], alsoLabelled = [], calls = [], installs = [], statuses = () => [], config = cfg, routes = [] }) {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    ...routes,
    [`${base}/issues?state=open&labels=needs-sebastiaan`, [{ number: 905, title: 'Q', html_url: 'u905', created_at: ago(300) }, ...alsoLabelled]],
    [`${base}/issues?state=all&labels=needs-install`, installs],
    [`${base}/issues/905/events`, events],
    [`${base}/issues/905/comments`, comments],
    [`${base}/commits/`, statuses],
    [`${base}/issues/`, []],
    [`${base}/pulls/`, []],
    [`${base}/pulls`, pulls],
    [`${base}/actions/runs`, { workflow_runs: [] }],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  const logged = (read) => (path, owner) => {
    calls.push(path)
    return read(path, owner)
  }
  return readRepo({ get: logged(gh.get), getNewest: logged(gh.getNewest), getAll: logged(gh.getAll) }, 'vanoorschot-dev/link-pilot', config, NOW)
}
const goodLink = 'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1?quick_pull=1&title=Example+task&body=Closes+%23905'
const READY = `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS`
// A hand-off as the Secretary writes it, with this link below "Open the pull request here".
const handOffWith = (link) => `${READY}\n\n**What changed:** an example.\n\n**Open the pull request here:**\n${link}\n\n1. Click the link.`
const byBot = (body, at = 10, url = 'c1') => ({ user: { login: 'vanoorschot-assistant' }, body, html_url: url, created_at: ago(at) })

test('a hand-off in a comment by someone other than the bot is ignored', async () => {
  const r = await readOneIssue({ comments: [{ user: { login: 'stranger' }, body: handOffWith(goodLink), html_url: 'cx', created_at: ago(5) }] })
  assert.equal(r.conversations[0].handedOff, false)
  assert.equal(r.conversations[0].compare, null)
  assert.equal(r.conversations[0].botCommentUrl, null)
})

test("the bot's hand-off gives the link to open the pull request exactly as written", async () => {
  const r = await readOneIssue({ comments: [byBot(handOffWith(goodLink))] })
  const c = r.conversations[0]
  assert.equal(c.handedOff, true)
  assert.equal(c.botFirstLine, READY)
  assert.deepEqual(c.compare, { url: goodLink, head: 'vanoorschot-assistant:b1' })
})

test('a hand-off whose compare link is no good, or not below "Open the pull request here", gives no link', async () => {
  const otherRepo = 'https://github.com/vanoorschot-dev/webserver/compare/main...vanoorschot-assistant:webserver:b2'
  const bad = await readOneIssue({ comments: [byBot(handOffWith(otherRepo))] })
  assert.deepEqual(bad.conversations[0].compare, { url: null, head: null })
  const elsewhere = await readOneIssue({ comments: [byBot(`${READY}\nSee ${goodLink}`)] })
  assert.deepEqual(elsewhere.conversations[0].compare, { url: null, head: null })
  // a hand-off without any compare link: the pull request is elsewhere
  const none = await readOneIssue({ comments: [byBot(`${READY}\nMerge here: https://github.com/vanoorschot-dev/link-pilot/pull/9`)] })
  assert.equal(none.conversations[0].handedOff, true)
  assert.equal(none.conversations[0].compare, null)
})

test('a hand-off gives the commit it was reviewed at and its "Merge here:" pull request', async () => {
  const merge = 'Merge here: https://github.com/vanoorschot-dev/agent-desk/pull/12'
  const c = (await readOneIssue({ comments: [byBot(`${READY}\n${merge}\n\nText.`)] })).conversations[0]
  assert.equal(c.reviewedSha, 'a'.repeat(40))
  assert.equal(c.mergeHere, 'vanoorschot-dev/agent-desk#12')
  // no full sha right after the words: none, though still a hand-off
  for (const first of ['READY TO MERGE: abc1234 · reviewer APPROVE', `READY TO MERGE: ${'A'.repeat(40)} · reviewer APPROVE`, `READY TO MERGE: ${'a'.repeat(41)} · reviewer APPROVE`, 'READY TO MERGE: see below']) {
    const r = (await readOneIssue({ comments: [byBot(`${first}\n${merge}`)] })).conversations[0]
    assert.equal(r.handedOff, true)
    assert.equal(r.reviewedSha, null)
  }
  // a question after it: neither counts
  const asked = (await readOneIssue({ comments: [byBot(`${READY}\n${merge}`, 50), byBot('Which port?', 10, 'c2')] })).conversations[0]
  assert.deepEqual([asked.reviewedSha, asked.mergeHere], [null, null])
})

test('a pull request knows whether the review gate runs in its repo; without it the gate is not read', async () => {
  const pull = { number: 912, state: 'open', title: 'Example change', html_url: 'u912', user: { login: BOT }, created_at: ago(20), updated_at: ago(5), labels: [], body: '', head: { label: `${BOT}:b912`, sha: 'b'.repeat(40) } }
  const calls = []
  const gated = (await readOneIssue({ pulls: [pull], calls })).conversations.find((c) => c.number === 912)
  assert.equal(gated.gated, true)
  assert.ok(calls.some((p) => p.includes('/statuses')))
  const without = []
  const plain = (await readOneIssue({ pulls: [pull], calls: without, config: { ...cfg, gateRepos: [] } })).conversations.find((c) => c.number === 912)
  assert.equal(plain.gated, false)
  assert.equal(plain.gate, null)
  assert.equal(without.some((p) => p.includes('/statuses')), false)
  // Sebastiaan opens it from the hand-off's compare link: still the Secretary's
  // branch on the bot's fork; from a branch of his own it isn't hers
  const opened = { ...pull, user: { login: cfg.ownerLogin } }
  const own = { ...opened, number: 913, head: { label: 'vanoorschot-dev:his-branch', sha: 'c'.repeat(40) } }
  const both = (await readOneIssue({ pulls: [opened, own], config: { ...cfg, gateRepos: [] } })).conversations
  assert.deepEqual(both.filter((c) => c.kind === 'pr').map((c) => [c.number, c.fromTeam, c.bySecretary]), [[912, true, true], [913, true, false]])
})

test('a question after the hand-off: the hand-off and its link no longer count', async () => {
  const r = await readOneIssue({ comments: [byBot(handOffWith(goodLink), 50, 'c1'), byBot('One more question: which port?\nDetails.', 10, 'c2')] })
  const c = r.conversations[0]
  assert.equal(c.handedOff, false)
  assert.equal(c.compare, null)
  assert.equal(c.botFirstLine, 'One more question: which port?')
  assert.equal(c.botCommentUrl, 'c2')
})

test('a long question is cut for the row', async () => {
  const r = await readOneIssue({ comments: [byBot('x'.repeat(500))] })
  assert.equal(r.conversations[0].botFirstLine.length, 160)
  assert.ok(r.conversations[0].botFirstLine.endsWith('…'))
})

test('the link to open the pull request: only the exact line below the words, only a good compare link', () => {
  const repo = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
  const at = (line) => openLinkIn(`${READY}\nOpen the pull request here\n\n${line}\nmore`, repo, BOT, 905)
  assert.deepEqual(at(goodLink), { url: goodLink, head: 'vanoorschot-assistant:b1' })
  assert.deepEqual(at(`<${goodLink}>`), { url: goodLink, head: 'vanoorschot-assistant:b1' })
  // the text above may quote the words; the last line with them counts
  const quoted = `${READY}\n\n- The hand-off says "Open the pull request here", then the link.\n\n**Open the pull request here:**\n${goodLink}\n\n1. Click the link.`
  assert.deepEqual(openLinkIn(quoted, repo, BOT, 905), { url: goodLink, head: 'vanoorschot-assistant:b1' })
  // a comment written in the browser has "\r\n" line ends
  assert.deepEqual(openLinkIn(`${READY}\r\n**Open the pull request here:**\r\n${goodLink}\r\n`, repo, BOT, 905), { url: goodLink, head: 'vanoorschot-assistant:b1' })
  const bare = goodLink.split('?')[0]
  // text around the link, a query a browser would change, another repo, a stranger's branch, dot segments
  assert.equal(at(`Here: ${goodLink}`), null)
  assert.equal(at(`${goodLink} (draft)`), null)
  assert.equal(at(`${bare}?title=a"b`), null)
  assert.equal(at(`${bare}?title=<script>`), null)
  assert.equal(at(`${bare}#frag`), null)
  assert.equal(at('https://github.com/vanoorschot-dev/webserver/compare/main...vanoorschot-assistant:webserver:b2'), null)
  assert.equal(at('https://github.com/vanoorschot-dev/link-pilot/compare/master...stranger:link-pilot:b1'), null)
  assert.equal(at('https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1/../../../x?quick_pull=1'), null)
  assert.equal(openLinkIn(goodLink, repo, BOT, 905), null)
  assert.equal(openLinkIn(null, repo, BOT, 905), null)
  assert.equal(openLinkIn('Open the pull request here', repo, BOT, 905), null)
})

test('the link to open the pull request may only fill in the title and a description that closes this issue', () => {
  const repo = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
  const bare = goodLink.split('?')[0]
  const at = (query, number = 905) => openLinkIn(`${READY}\nOpen the pull request here\n${bare}${query}`, repo, BOT, number)
  // the hand-off's own link, also with the keys in another order or a spelled-out keyword
  assert.deepEqual(at('?quick_pull=1&title=Example+task&body=Closes+%23905'), { url: goodLink, head: 'vanoorschot-assistant:b1' })
  assert.notEqual(at('?body=Fixes+%23905&title=Example+task'), null)
  assert.notEqual(at('?body=resolved+%23905'), null)
  // another key: it would set more than the title and description
  assert.equal(at('?quick_pull=1&title=Example+task&body=Closes+%23905&labels=secretary'), null)
  assert.equal(at('?quick_pull=1&template=x.md&body=Closes+%23905'), null)
  // a key twice: which one GitHub takes is not ours to guess
  assert.equal(at('?title=Example+task&body=Closes+%23905&body=Closes+%23999'), null)
  // the first closing reference is another issue, or another repo's
  assert.equal(at('?quick_pull=1&title=Example+task&body=Closes+%23999', 901), null)
  assert.equal(at('?quick_pull=1&body=Closes+%23999%0ACloses+%23905'), null)
  assert.equal(at('?quick_pull=1&body=Closes+vanoorschot-dev%2Fwebserver%23905'), null)
  // no description that closes it, or no query at all
  assert.equal(at('?quick_pull=1&title=Example+task&body=See+%23905'), null)
  assert.equal(at('?quick_pull=1&title=Example+task'), null)
  assert.equal(at(''), null)
})

test('the link to open the pull request: the review gate must read this issue too', () => {
  const repo = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
  const bare = goodLink.split('?')[0]
  const at = (query) => openLinkIn(`${READY}\nOpen the pull request here\n${bare}${query}`, repo, BOT, 905)
  // GitHub would close #905 first, but the gate's pattern skips "Closes:" and
  // reads #999; as the issue writes it, and with the colon encoded (a bare ":"
  // already fails the plain-query check)
  assert.equal(at('?quick_pull=1&title=Example+task&body=Closes:+%23905%0ACloses+%23999'), null)
  assert.equal(at('?quick_pull=1&title=Example+task&body=Closes%3A+%23905%0ACloses+%23999'), null)
  assert.notEqual(at('?quick_pull=1&title=Example+task&body=Closes%3A+%23905%0ACloses+%23905'), null)
  // "owner/name#905" closes it for GitHub, but the gate finds no reference at all
  assert.equal(at('?quick_pull=1&body=Closes+vanoorschot-dev%2Flink-pilot%23905'), null)
  assert.equal(at('?quick_pull=1&body=Closes+https%3A%2F%2Fgithub.com%2Fvanoorschot-dev%2Flink-pilot%2Fissues%2F905'), null)
  // both read #905 first
  assert.notEqual(at('?quick_pull=1&body=Closes+%23905%0ACloses+%23999'), null)
  // the gate reads #905 first, GitHub reads another repo's issue first: still no button
  assert.equal(at('?quick_pull=1&body=Closes+vanoorschot-dev%2Fwebserver%23901%0ACloses+%23905'), null)
})

test('the runbook step: an "Install:" line with a file on the default branch of a watched repo', () => {
  const step = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md#step-3'
  assert.equal(runbookIn(`${READY}\nInstall: ${step}\n`, cfg), step)
  assert.equal(runbookIn(`${READY}\r\nInstall: ${step}\r\nmore`, cfg), step)
  assert.equal(runbookIn(`**Install:** <${step}>`, cfg), step)
  assert.equal(runbookIn('Install: https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md', cfg), 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md')
  // a repo with another default branch: that branch, not master
  const withWebserver = { ...cfg, repos: [...cfg.repos, 'vanoorschot-dev/webserver'] }
  const onMain = 'https://github.com/vanoorschot-dev/webserver/blob/main/docs/runbook.md#step-1'
  assert.equal(runbookIn(`Install: ${onMain}`, withWebserver), onMain)
  assert.equal(runbookIn('Install: https://github.com/vanoorschot-dev/webserver/blob/master/docs/runbook.md', withWebserver), null)
  const rejected = [
    // a commit (a fork's commits show under the org's address too), another branch
    `https://github.com/vanoorschot-dev/link-pilot/blob/${'c'.repeat(40)}/docs/runbook.md`,
    'https://github.com/vanoorschot-dev/link-pilot/blob/desk-next-step/docs/runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot/blob/Master/docs/runbook.md',
    // not a file on a branch: a compare page, an issue, the raw view, the repo itself
    'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1',
    'https://github.com/vanoorschot-dev/link-pilot/issues/905',
    'https://github.com/vanoorschot-dev/link-pilot/raw/master/docs/runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot/blob/master/',
    'https://github.com/vanoorschot-dev/link-pilot/blob/master//runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot',
    // a repo the desk doesn't watch, someone else's, look-alikes
    'https://github.com/vanoorschot-dev/other/blob/master/docs/runbook.md',
    'https://github.com/stranger/link-pilot/blob/master/docs/runbook.md',
    'https://github.com/vanoorschot-dev-x/link-pilot/blob/master/docs/runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot-x/blob/master/docs/runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot.git/blob/master/docs/runbook.md',
    'https://evil.test/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md',
    'http://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md',
    // a query, dot segments (encoded too)
    'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md?plain=1',
    'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md?',
    'https://github.com/vanoorschot-dev/x/../link-pilot/blob/master/docs/runbook.md',
    'https://github.com/vanoorschot-dev/link-pilot/blob/master/%2e%2e/%2e%2e/stranger/y'
  ]
  for (const link of rejected) assert.equal(runbookIn(`Install: ${link}`, cfg), null, link)
  assert.equal(runbookIn(`Install: ${step} (step 3)`, cfg), null)
  assert.equal(runbookIn(`See ${step}`, cfg), null)
  assert.equal(runbookIn(null, cfg), null)
})

test('long runs of empty lines or spaces do not make the hand-off search slow', () => {
  const repo = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
  const start = performance.now()
  for (const filler of ['\n', ' ', '\t', '\r\n']) {
    const body = `Open the pull request here${filler.repeat(5000)}Install:${filler.repeat(5000)}x`
    assert.equal(runbookIn(body, cfg), null)
    assert.equal(openLinkIn(body, repo, BOT, 905), null)
    assert.equal(stepsIn(`Your steps:\n1. a${filler.repeat(5000)}`, cfg, ON_905)?.[0].url ?? null, null)
  }
  assert.ok(performance.now() - start < 100)
})

// The steps block of a hand-off, as the Secretary writes it.
const PR_STEP = 'https://github.com/SebastiaanvanOorschot/HobbyHub/pull/913'
const PAGE_STEP = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/page.md'
const withSteps = (...steps) => `${READY}\n\n**What changed:** an example.\n\nYour steps:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\nMore text.`

test('the steps block: numbered lines below "Your steps:", each with its words and link', () => {
  assert.deepEqual(stepsIn(withSteps(`Look at the page first: ${PAGE_STEP}`, `Merge HobbyHub#913: ${PR_STEP}`, `Open the pull request here: ${goodLink}`), cfg, ON_905), [
    { text: 'Look at the page first', url: PAGE_STEP },
    { text: 'Merge HobbyHub#913', url: PR_STEP },
    { text: 'Open the pull request here', url: goodLink }
  ])
  // "\r\n" line ends, a link in angle brackets, no link at all
  assert.deepEqual(stepsIn(`Your steps:\r\n1. Merge it: <${PR_STEP}>\r\n2. Tell nobody\r\n`, cfg, ON_905), [
    { text: 'Merge it', url: PR_STEP },
    { text: 'Tell nobody', url: null }
  ])
  // the block ends at the first line that isn't the next number
  assert.deepEqual(stepsIn(`Your steps:\n1. One: ${PR_STEP}\n3. Three: ${PR_STEP}\n2. Two: ${PR_STEP}`, cfg, ON_905).length, 1)
  assert.deepEqual(stepsIn(`Your steps:\n\n1. One: ${PR_STEP}`, cfg, ON_905), null)
  // the heading must be the whole line; the last one counts
  assert.equal(stepsIn(`**Your steps:**\n1. One: ${PR_STEP}`, cfg, ON_905), null)
  assert.equal(stepsIn(`Your steps: below\n1. One: ${PR_STEP}`, cfg, ON_905), null)
  assert.deepEqual(stepsIn(`Your steps:\n1. Quoted: ${PAGE_STEP}\n\nYour steps:\n1. Real: ${PR_STEP}`, cfg, ON_905), [{ text: 'Real', url: PR_STEP }])
  assert.equal(stepsIn(READY, cfg, ON_905), null)
  assert.equal(stepsIn(null, cfg, ON_905), null)
})

test('a step link becomes a button only on github.com under the org or his own account', () => {
  const ok = [
    PR_STEP,
    PAGE_STEP,
    'https://github.com/vanoorschot-dev/link-pilot/pull/905/files',
    'https://github.com/vanoorschot-dev/link-pilot/issues/905#issuecomment-1',
    'https://github.com/orgs/vanoorschot-dev/projects/1',
    goodLink
  ]
  for (const link of ok) assert.equal(stepLink(link, cfg, ON_905), link, link)
  const rejected = [
    'https://github.com/orgs/stranger/projects/1',
    'http://github.com/vanoorschot-dev/link-pilot/pull/905',
    'https://evil.test/vanoorschot-dev/link-pilot/pull/905',
    'https://github.com.evil.test/vanoorschot-dev/link-pilot/pull/905',
    'https://user@github.com/vanoorschot-dev/link-pilot/pull/905',
    'https://user:pw@github.com/vanoorschot-dev/link-pilot/pull/905',
    'https://github.com:8443/vanoorschot-dev/link-pilot/pull/905',
    'https://github.com:443/vanoorschot-dev/link-pilot/pull/905',
    'https://GitHub.com/vanoorschot-dev/link-pilot/pull/905',
    'https://github.com/stranger/link-pilot/pull/905',
    'https://github.com/vanoorschot-dev-x/link-pilot/pull/905',
    'https://github.com/vanoorschot-dev/x/../../stranger/y',
    'https://github.com/vanoorschot-dev/link-pilot/%2e%2e/%2e%2e/stranger/y',
    // a query, except a compare page's own keys
    'https://github.com/vanoorschot-dev/link-pilot/pull/905?diff=split',
    `${goodLink}&labels=secretary`,
    'https://github.com/vanoorschot-dev/link-pilot/compare/master...stranger:link-pilot:b1?quick_pull=1',
    'https://github.com/SebastiaanvanOorschot/HobbyHub/compare/master...vanoorschot-assistant:HobbyHub:b1',
    'not a link'
  ]
  for (const link of rejected) assert.equal(stepLink(link, cfg, ON_905), null, link)
  // a compare page of the org's repos, also another repo than the hand-off's
  assert.equal(stepLink('https://github.com/vanoorschot-dev/agent-desk/compare/master...vanoorschot-assistant:agent-desk:b2', cfg, ON_905), 'https://github.com/vanoorschot-dev/agent-desk/compare/master...vanoorschot-assistant:agent-desk:b2')
  // an unsafe link: the step keeps its words, without a button
  assert.deepEqual(stepsIn('Your steps:\n1. Have a look: https://evil.test/x', cfg, ON_905), [{ text: 'Have a look', url: null }])
})

test('a compare step closes only what the open row would: this issue in its own repo, nothing elsewhere', () => {
  const own = goodLink.split('?')[0]
  const other = 'https://github.com/vanoorschot-dev/agent-desk/compare/master...vanoorschot-assistant:agent-desk:b2'
  // the hand-off's own link in its own repo: a button
  assert.equal(stepLink(goodLink, cfg, ON_905), goodLink)
  // its own repo, but closing another issue, or nothing, or only for GitHub
  for (const query of ['?quick_pull=1&body=Closes+%23999', '?quick_pull=1&title=Example+task', '', '?quick_pull=1&body=Closes%3A+%23905%0ACloses+%23999']) {
    assert.equal(stepLink(`${own}${query}`, cfg, ON_905), null, query)
  }
  // another repo: no closing reference at all, by GitHub's reading or the gate's
  assert.equal(stepLink(`${other}?quick_pull=1&title=Example+task&body=Example+change`, cfg, ON_905), `${other}?quick_pull=1&title=Example+task&body=Example+change`)
  for (const body of ['Closes+%23905', 'Fixes+%23901', 'Closes%3A+%23905', 'Closes:+%23905', 'resolves+vanoorschot-dev%2Flink-pilot%23905', 'See+it.%0ACloses+https%3A%2F%2Fgithub.com%2Fvanoorschot-dev%2Flink-pilot%2Fissues%2F905']) {
    assert.equal(stepLink(`${other}?quick_pull=1&body=${body}`, cfg, ON_905), null, body)
  }
  // in a steps block: the words stay, without a button
  assert.deepEqual(stepsIn(`Your steps:\n1. Open it: ${own}?quick_pull=1&body=Closes+%23999`, cfg, ON_905), [{ text: 'Open it', url: null }])
})

// readOneIssue's issue #905 handed off with these steps, and GitHub's
// answers for the pull requests the steps name: `pulls` per "name/number",
// `heads` per compare branch, `statuses` for link-pilot's head commits
// (link-pilot has the review gate in these settings, HobbyHub doesn't).
// `body`: the whole hand-off instead of withSteps(...steps).
function readWithSteps(steps, { pulls = {}, heads = {}, statuses = () => [], blockedBy = [], calls = [], body = withSteps(...steps) } = {}) {
  const pull = (path) => {
    calls.push(path)
    const pr = pulls[path.split('/').slice(-3).filter((p) => p !== 'pulls').join('/')]
    if (!pr) throw new Error('GitHub answered 404')
    return pr
  }
  const base = '/repos/vanoorschot-dev/link-pilot'
  return readOneIssue({
    comments: [byBot(body, 10, 'c1')],
    statuses,
    routes: [
      [`${base}/pulls?head=`, (path) => {
        calls.push(path)
        return heads[decodeURIComponent(path.match(/head=([^&]+)/)[1])] ?? []
      }],
      [`${base}/pulls/9`, pull],
      [`${base}/issues/905/dependencies/blocked_by`, blockedBy],
      ['/repos/SebastiaanvanOorschot/HobbyHub/pulls/', pull],
      ['/repos/vanoorschot-dev/HobbyHub/pulls/', pull]
    ]
  })
}
const merged = { state: 'closed', merged_at: ago(5) }

test('the current step is the first one GitHub does not show as done', async () => {
  const steps = [`Merge HobbyHub#913: ${PR_STEP}`, `Open the pull request here: ${goodLink}`, `Look at the page: ${PAGE_STEP}`]
  const calls = []
  // nothing done yet: step 1, and step 2 is not even checked
  const first = await readWithSteps(steps, { pulls: { 'HobbyHub/913': { state: 'open' } }, calls })
  assert.deepEqual(first.conversations[0].steps, { count: 3, current: { number: 1, text: 'Merge HobbyHub#913', url: PR_STEP, waitsFor: null } })
  assert.deepEqual(calls, ['/repos/SebastiaanvanOorschot/HobbyHub/pulls/913'])
  // merged: step 2, until an open or merged pull request exists for the compare link's branch
  const second = await readWithSteps(steps, { pulls: { 'HobbyHub/913': merged } })
  assert.equal(second.conversations[0].steps.current.number, 2)
  // the pull request is open: step 3, which GitHub can't check, so it stays
  const third = await readWithSteps(steps, { pulls: { 'HobbyHub/913': merged }, heads: { 'vanoorschot-assistant:b1': [{ number: 920, state: 'open', merged_at: null }] } })
  assert.deepEqual(third.conversations[0].steps.current, { number: 3, text: 'Look at the page', url: PAGE_STEP, waitsFor: null })
  // a pull request GitHub doesn't show: not done, never skipped
  const unread = await readWithSteps(steps, { pulls: {} })
  assert.equal(unread.conversations[0].steps.current.number, 1)
})

test('a pull request closed without merging: its step is not done, and waits', async () => {
  const steps = [`Merge HobbyHub#913: ${PR_STEP}`, `Look at the page: ${PAGE_STEP}`]
  const r = await readWithSteps(steps, { pulls: { 'HobbyHub/913': { state: 'closed', merged_at: null } } })
  assert.deepEqual(r.conversations[0].steps.current, { number: 1, text: 'Merge HobbyHub#913', url: PR_STEP, waitsFor: 'closed without merging' })
})

test('a compare step is done only once an open or merged pull request exists for its branch', async () => {
  const steps = [`Open the pull request here: ${goodLink}`, `Look at the page: ${PAGE_STEP}`]
  const at = async (found) => (await readWithSteps(steps, { heads: { 'vanoorschot-assistant:b1': found } })).conversations[0].steps.current.number
  assert.equal(await at([]), 1)
  // one closed without merging doesn't count; an open or merged one does
  assert.equal(await at([{ number: 920, state: 'closed', merged_at: null }]), 1)
  assert.equal(await at([{ number: 920, state: 'closed', merged_at: null }, { number: 921, state: 'open', merged_at: null }]), 2)
  assert.equal(await at([{ number: 920, state: 'closed', merged_at: ago(3) }]), 2)
})

test("a pull request step in a repo with the review gate waits until the gate is green", async () => {
  const step = 'https://github.com/vanoorschot-dev/link-pilot/pull/920'
  const open = { state: 'open', merged_at: null, head: { sha: SHA } }
  const read = async (statuses) => (await readWithSteps([`Merge link-pilot#920: ${step}`], { pulls: { 'link-pilot/920': open }, statuses })).conversations[0].steps.current.waitsFor
  assert.equal(await read(() => [status('review-gate', 'success', 'handed off on #905 for bbbbbbb')]), null)
  assert.equal(await read(() => [status('review-gate', 'failure', 'no hand-off yet')]), 'review-gate not green yet (no hand-off yet)')
  assert.equal(await read(() => []), 'review-gate not green yet (no review-gate status yet)')
  // set by someone other than the workflow: as missing, like the merge row
  assert.equal(await read(() => [status('review-gate', 'success', 'looks fine', 'stranger')]), 'review-gate not green yet (no review-gate status yet)')
  // HobbyHub has no gate here: an open pull request is simply the current step
  const hobby = await readWithSteps([`Merge HobbyHub#913: ${PR_STEP}`], { pulls: { 'HobbyHub/913': { state: 'open', merged_at: null } } })
  assert.equal(hobby.conversations[0].steps.current.waitsFor, null)
})

test('every step done, no block, or no hand-off', async () => {
  const done = await readWithSteps([`Merge HobbyHub#913: ${PR_STEP}`], { pulls: { 'HobbyHub/913': merged } })
  assert.deepEqual(done.conversations[0].steps, { count: 1, current: null })
  const none = await readOneIssue({ comments: [byBot(handOffWith(goodLink))] })
  assert.equal(none.conversations[0].steps, null)
  // a question, even with a block in it, is no hand-off
  const question = await readOneIssue({ comments: [byBot(`Which one?\n\nYour steps:\n1. Merge: ${PR_STEP}`)] })
  assert.equal(question.conversations[0].steps, null)
})

test('a step whose link is not safe stays the current step, without a button, and is not read', async () => {
  const calls = []
  const r = await readWithSteps(['Merge it: https://github.com/stranger/x/pull/1', `Then: ${PR_STEP}`], { calls })
  assert.deepEqual(r.conversations[0].steps.current, { number: 1, text: 'Merge it', url: null, waitsFor: null })
  assert.deepEqual(calls, [])
})

// A hand-off with a "Look first" picture for the HobbyHub pull request on its
// "Merge here:" line, and that pull request as step 1.
const ORG_PR = 'https://github.com/vanoorschot-dev/HobbyHub/pull/913'
const DOCS_PR = 'https://github.com/vanoorschot-dev/link-pilot/pull/9'
const LOOK = 'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/123456/artifacts/7890'
const LOOK_STEPS = [`Merge HobbyHub#913: ${ORG_PR}`, `Merge the docs: ${DOCS_PR}`]
const withLook = (top, steps = LOOK_STEPS) => `${READY}\n${top.join('\n')}\nDocs: none, because an example.\n\nYour steps:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n`
const lookOf = async (body, pulls = { 'HobbyHub/913': { state: 'open', merged_at: null } }) => (await readWithSteps([], { body, pulls })).conversations[0].steps?.current?.lookFirst ?? null

test('"Look first" below "Merge here:" is a second link on the step of that pull request', async () => {
  const body = withLook([`Merge here: ${ORG_PR}`, `Look first: ${LOOK}`])
  const r = await readWithSteps([], { body, pulls: { 'HobbyHub/913': { state: 'open', merged_at: null } } })
  assert.deepEqual(r.conversations[0].steps, { count: 2, current: { number: 1, text: 'Merge HobbyHub#913', url: ORG_PR, waitsFor: null, lookFirst: LOOK } })
  // "\r\n" line ends and spaces after the link
  assert.equal(await lookOf(body.replaceAll('\n', '\r\n').replace(LOOK, `${LOOK}  `)), LOOK)
  // also when the step links a tab of that pull request
  assert.equal(await lookOf(withLook([`Merge here: ${ORG_PR}`, `Look first: ${LOOK}`], [`Merge it: ${ORG_PR}/files`])), LOOK)
  // it never waits for the look: once merged, the next step, without the picture
  const next = await readWithSteps([], { body, pulls: { 'HobbyHub/913': merged, 'link-pilot/9': { state: 'open', merged_at: null, head: { sha: SHA } } } })
  assert.equal(next.conversations[0].steps.current.number, 2)
  assert.equal(next.conversations[0].steps.current.lookFirst, undefined)
})

test('"Look first" counts only directly below a "Merge here:" line that is the second line', async () => {
  const misplaced = [
    [`Merge here: ${ORG_PR}`, '', `Look first: ${LOOK}`],
    [`Look first: ${LOOK}`, `Merge here: ${ORG_PR}`],
    ['Some words first.', `Merge here: ${ORG_PR}`, `Look first: ${LOOK}`],
    [`Look first: ${LOOK}`],
    [`Merge here: ${ORG_PR}/files`, `Look first: ${LOOK}`],
    [`Merge here: <${ORG_PR}>`, `Look first: ${LOOK}`],
    [`**Merge here:** ${ORG_PR}`, `Look first: ${LOOK}`],
    [`Merge here: ${ORG_PR}`, `**Look first:** ${LOOK}`],
    [`Merge here: ${ORG_PR}`, `  Look first: ${LOOK}`]
  ]
  for (const top of misplaced) assert.equal(await lookOf(withLook(top)), null, top.join(' | '))
})

test('"Look first" takes only a HobbyHub run artifact of the org, exactly in that form', () => {
  const at = (link) => lookFirstIn(`${READY}\nMerge here: ${ORG_PR}\nLook first: ${link}`)
  assert.deepEqual(at(LOOK), { pull: 'vanoorschot-dev/hobbyhub#913', url: LOOK })
  const rejected = [
    'https://github.com/vanoorschot-dev/agent-desk/actions/runs/123456/artifacts/7890',
    'https://github.com/vanoorschot-dev/hobbyhub/actions/runs/123456/artifacts/7890',
    'https://github.com/stranger/HobbyHub/actions/runs/123456/artifacts/7890',
    'https://github.com/SebastiaanvanOorschot/HobbyHub/actions/runs/123456/artifacts/7890',
    `${LOOK}?download=1`,
    `${LOOK}#top`,
    `${LOOK}/`,
    'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/123456/artifacts/../../../../stranger/x',
    'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/123456/../artifacts/7890',
    'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/123456/artifacts/%2e%2e',
    'https://github.com/vanoorschot-dev/HobbyHub/actions/runs/abc/artifacts/7890',
    'https://github.com/vanoorschot-dev/HobbyHub/pull/913',
    LOOK.replace('https:', 'http:'),
    LOOK.replace('github.com', 'github.com.evil.test'),
    LOOK.replace('github.com', 'user@github.com'),
    `<${LOOK}>`,
    `${LOOK} and more`,
    `${LOOK}.`
  ]
  for (const link of rejected) assert.equal(at(link), null, link)
})

test('"Look first" is not on a step of another pull request, nor without a steps block', async () => {
  // "Merge here:" names another pull request than the current step's
  const other = withLook(['Merge here: https://github.com/vanoorschot-dev/HobbyHub/pull/914', `Look first: ${LOOK}`])
  assert.equal(await lookOf(other), null)
  // the same number in another repo
  const elsewhere = withLook([`Merge here: ${ORG_PR}`, `Look first: ${LOOK}`], [`Merge it: ${PR_STEP}`])
  assert.equal(await lookOf(elsewhere), null)
  // a step without a safe link
  assert.equal(await lookOf(withLook([`Merge here: ${ORG_PR}`, `Look first: ${LOOK}`], ['Merge it: https://github.com/stranger/HobbyHub/pull/913'])), null)
  // no "Your steps:" block: no step, and the link is nowhere in what was read
  const r = await readWithSteps([], { body: `${READY}\nMerge here: ${ORG_PR}\nLook first: ${LOOK}\n` })
  assert.equal(r.conversations[0].steps, null)
  assert.doesNotMatch(JSON.stringify(r.conversations), /artifacts/)
})

test('a handed-off issue knows the open issues that block it', async () => {
  const blockedBy = [
    { number: 940, state: 'open', repository_url: 'https://api.github.com/repos/vanoorschot-dev/webserver' },
    { number: 941, state: 'closed', repository_url: 'https://api.github.com/repos/vanoorschot-dev/link-pilot' }
  ]
  const r = await readWithSteps([`Merge HobbyHub#913: ${PR_STEP}`], { pulls: { 'HobbyHub/913': { state: 'open' } }, blockedBy })
  assert.deepEqual(r.conversations[0].blockedBy, [{ fullName: 'vanoorschot-dev/webserver', number: 940 }])
  // GitHub refuses the read: unknown (null), and the repo still loads
  const refused = await readWithSteps([`Merge HobbyHub#913: ${PR_STEP}`], { pulls: { 'HobbyHub/913': { state: 'open' } }, blockedBy: () => { throw new Error('GitHub answered 403') } })
  assert.equal(refused.conversations[0].blockedBy, null)
  // a question: not read
  const calls = []
  await readOneIssue({ comments: [byBot('Which port?')], calls })
  assert.equal(calls.some((p) => p.includes('/dependencies/')), false)
})

test('getAll follows the Link header to the next pages, only on the API host', async () => {
  const page = (data, link = null) => ({ status: 200, ok: true, json: async () => data, headers: { get: (h) => ({ link, etag: null })[h] ?? null } })
  const fetchImpl = async (url) => {
    if (url.endsWith('after=c2')) return page([{ n: 3 }])
    if (url.endsWith('after=c1')) return page([{ n: 2 }], '<https://api.github.com/orgs/o/projectsV2/1/items?after=c2>; rel="next"')
    return page([{ n: 1 }], '<https://api.github.com/orgs/o/projectsV2/1/items?after=c1>; rel="next"')
  }
  const gh = createGitHub(cfg, { fetchImpl })
  assert.deepEqual(await gh.getAll('/orgs/o/projectsV2/1/items', 'o'), [{ n: 1 }, { n: 2 }, { n: 3 }])
  assert.deepEqual(await gh.getAll('/orgs/o/projectsV2/1/items', 'o', 2), [{ n: 1 }, { n: 2 }])
  const elsewhere = createGitHub(cfg, { fetchImpl: async () => page([{ n: 1 }], '<https://evil.test/x?after=c9>; rel="next"') })
  assert.deepEqual(await elsewhere.getAll('/x', 'o'), [{ n: 1 }])
})

// An open pull request #912 of the bot in link-pilot, with a full head sha.
const SHA = 'b'.repeat(40)
const botPr = { number: 912, state: 'open', title: 'T', html_url: 'u912', created_at: ago(9), updated_at: ago(9), draft: false, body: 'Closes #905', user: { login: 'vanoorschot-assistant' }, head: { label: 'vanoorschot-assistant:b1', sha: SHA, repo: { owner: { login: 'vanoorschot-assistant' } } } }
const prOf = (r) => r.conversations.find((c) => c.number === 912)

// A commit status as GitHub's list of statuses gives it, set by the gate's
// workflow unless `creator` says otherwise.
const status = (context, state, description, creator = 'github-actions[bot]') => ({ context, state, description, creator: { login: creator } })
// The Merge rows readRepo's result gives.
const mergeRows = (r) => nextSteps([r]).lines.filter((l) => l.action === 'merge')

test("the review gate is read from the pull request's head commit", async () => {
  const seen = []
  const statuses = (path) => {
    seen.push(path)
    // newest first: the newest review-gate status counts
    return [status('ci', 'success', 'ok'), status('review-gate', 'success', 'handed off on #905 for bbbbbbb'), status('review-gate', 'failure', 'no hand-off yet')]
  }
  const r = await readOneIssue({ pulls: [botPr], statuses })
  assert.deepEqual(prOf(r).gate, { state: 'success', reason: 'handed off on #905 for bbbbbbb' })
  assert.deepEqual(seen, [`/repos/vanoorschot-dev/link-pilot/commits/${SHA}/statuses?per_page=100`])
  assert.deepEqual(mergeRows(r).map((l) => l.item.number), [912])
})

test('no review-gate status, or one GitHub refuses to show', async () => {
  const missing = await readOneIssue({ pulls: [botPr], statuses: () => [status('ci', 'success', 'ok')] })
  assert.deepEqual(prOf(missing).gate, { state: 'missing', reason: 'no review-gate status yet' })
  const refused = await readOneIssue({ pulls: [botPr], statuses: () => { throw new Error('GitHub /x answered 403') } })
  assert.deepEqual(prOf(refused).gate, { state: 'unread', reason: 'review-gate could not be read (GitHub /x answered 403)' })
  // pending, with its description
  const pending = await readOneIssue({ pulls: [botPr], statuses: () => [status('review-gate', 'pending', 'checking…')] })
  assert.deepEqual(prOf(pending).gate, { state: 'pending', reason: 'checking…' })
})

test('a review-gate status set by anyone but the workflow does not count', async () => {
  // Anyone with write access can set a status with that name.
  const forged = await readOneIssue({ pulls: [botPr], statuses: () => [status('review-gate', 'success', 'looks fine', 'stranger'), status('review-gate', 'failure', 'no hand-off yet')] })
  assert.deepEqual(prOf(forged).gate, { state: 'failure', reason: 'no hand-off yet' })
  const only = await readOneIssue({ pulls: [botPr], statuses: () => [status('review-gate', 'success', 'looks fine', 'SebastiaanvanOorschot'), { context: 'review-gate', state: 'success' }] })
  assert.deepEqual(prOf(only).gate, { state: 'missing', reason: 'no review-gate status yet' })
  assert.deepEqual(mergeRows(only), [])
})

test('in a repo without the review gate, a green status makes no Merge row', async () => {
  const calls = []
  const r = await readOneIssue({ pulls: [botPr], calls, statuses: () => [status('review-gate', 'success', 'handed off')], config: { ...cfg, gateRepos: ['vanoorschot-dev/assistant'] } })
  assert.equal(prOf(r).gate, null)
  assert.ok(!calls.some((p) => p.includes('/statuses')))
  assert.deepEqual(mergeRows(r), [])
})

test('items with the install label whose change is in, with the runbook step from the bot', async () => {
  const step = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md#step-3'
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, [
      { number: 931, state: 'closed', title: 'Example install', html_url: 'u931', created_at: ago(900), closed_at: ago(65) },
      { number: 932, state: 'closed', title: 'Example change', html_url: 'u932', created_at: ago(800), pull_request: { merged_at: ago(40) } },
      // not in yet: an open issue (labelled at the hand-off, before the
      // merge), an open pull request, and one closed without a merge
      { number: 933, state: 'open', title: 'Example open', html_url: 'u933', created_at: ago(700) },
      { number: 934, state: 'open', title: 'Example open PR', html_url: 'u934', created_at: ago(600), pull_request: { merged_at: null } },
      { number: 935, state: 'closed', title: 'Example dropped PR', html_url: 'u935', created_at: ago(500), pull_request: { merged_at: null } }
    ]],
    [`${base}/issues/931/events`, [{ event: 'labeled', label: { name: 'needs-install' }, created_at: ago(60) }, { event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(30) }]],
    [`${base}/issues/931/comments`, [
      byBot(`${READY}\nInstall: ${step}`, 70),
      // a stranger's runbook link doesn't count, and a later bot comment without one keeps the earlier
      { user: { login: 'stranger' }, body: 'Install: https://github.com/vanoorschot-dev/link-pilot/blob/master/evil.md', created_at: ago(20) },
      byBot('Thanks.', 10)
    ]],
    [`${base}/issues/932/comments`, [byBot('No runbook here.', 5)]],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, []],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
  assert.deepEqual(r.installs, [
    // not in the updater's repo: installed by hand
    { kind: 'issue', number: 931, title: 'Example install', url: 'u931', createdAt: ago(900), mergedAt: ago(65), labelAt: ago(60), runbook: step, handedOff: true, handOffAt: ago(70), blockedBy: [], updater: null },
    // the bot's comment is no hand-off
    { kind: 'pr', number: 932, title: 'Example change', url: 'u932', createdAt: ago(800), mergedAt: ago(40), labelAt: null, runbook: null, handedOff: false, handOffAt: null, blockedBy: [], updater: null }
  ])
})

test('an install item leaves the list once its label is gone, at the next read', async () => {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const state = { labelled: [{ number: 931, state: 'closed', title: 'Example install', html_url: 'u931', created_at: ago(900), closed_at: ago(65) }] }
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, () => state.labelled],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, []],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  assert.deepEqual((await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)).installs.map((i) => i.number), [931])
  // the Secretary took the label off after his report
  state.labelled = []
  assert.deepEqual((await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)).installs, [])
})

test('an install item knows the open issues that block it; a pull request is not asked', async () => {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const calls = []
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, [
      { number: 931, state: 'closed', title: 'Example install', html_url: 'u931', created_at: ago(900), closed_at: ago(65) },
      { number: 932, state: 'closed', title: 'Example change', html_url: 'u932', created_at: ago(800), pull_request: { merged_at: ago(40) } }
    ]],
    [`${base}/issues/931/dependencies/blocked_by`, (path) => {
      calls.push(path)
      return [
        { number: 940, state: 'open', repository_url: 'https://api.github.com/repos/vanoorschot-dev/webserver' },
        { number: 941, state: 'closed', repository_url: 'https://api.github.com/repos/vanoorschot-dev/link-pilot' }
      ]
    }],
    [`${base}/issues/932/dependencies`, () => { throw new Error('a pull request is not asked') }],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, []],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
  assert.deepEqual(r.installs.map((i) => [i.number, i.blockedBy]), [[931, [{ fullName: 'vanoorschot-dev/webserver', number: 940 }]], [932, []]])
  assert.equal(calls.length, 1)
})

// A repo with closed install items 931, 932, …, each labelled 60 minutes ago
// (except those in `unlabelled`, or with their own events in `eventsOf`),
// with the bot's hand-off naming `runbookOf` its runbook step and the
// comments in `comments` after it.
function readInstallItems({ comments = {}, unlabelled = [], eventsOf = {}, runbookOf = () => RUNBOOK } = {}) {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const numbers = Object.keys(comments).map(Number)
  const item = (number) => ({ number, state: 'closed', title: `Example install ${number}`, html_url: `u${number}`, created_at: ago(900), closed_at: ago(200 - number % 100) })
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, numbers.map(item)],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, []],
    [`${base}/issues/`, (path) => {
      const [, number, what] = path.match(/\/issues\/(\d+)\/(\w+)/)
      if (what === 'events') return eventsOf[number] ?? (unlabelled.includes(Number(number)) ? [] : [labelEvent('labeled', 60)])
      if (what === 'comments') return [byBot(`${READY}\nInstall: ${runbookOf(Number(number))}`, 90), ...comments[number]]
      return []
    }],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  return readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
}
const RUNBOOK = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/runbook.md'
const byMe = (body, at = 10, login = 'SebastiaanvanOorschot') => ({ user: { login }, body, created_at: ago(at) })
const labelEvent = (event, at) => ({ event, label: { name: 'needs-install' }, created_at: ago(at) })

test('the install row comes back when the label is set again after his report', async () => {
  const report = [byMe('Installed, but step 3 failed.', 70)]
  const r = await readInstallItems({
    comments: { 931: report, 932: report },
    eventsOf: {
      // label, report: the row ends, whatever the report says further on
      931: [labelEvent('labeled', 120)],
      // label, report, label off and set again: the label is newer, the row is back
      932: [labelEvent('labeled', 120), labelEvent('unlabeled', 40), labelEvent('labeled', 39)]
    }
  })
  assert.deepEqual(r.installs.map((i) => i.number), [932])
})

test("Sebastiaan's report starting with Installed, after the label, ends the install row", async () => {
  const r = await readInstallItems({
    comments: {
      // someone else's report doesn't count
      931: [byMe('Installed.', 10, 'stranger')],
      // a report from before the label was set is for an earlier install
      932: [byMe('Installed on VM 102.', 70)],
      // only at the start of the text
      933: [byMe('Not yet.\nInstalled on VM 102 tomorrow.')],
      // not a word of its own
      934: [byMe('Installedx')],
      // without a label time a report doesn't count
      935: [byMe('Installed.')],
      // these end the row: also in bold, with leading whitespace, after a
      // colon, and with his login in another case
      936: [byMe('**Installed** on VM 102, all checks fine.')],
      937: [byMe('  \nInstalled: done')],
      938: [byMe('Installed', 10, 'sebastiaanvanoorschot')]
    },
    unlabelled: [935]
  })
  assert.deepEqual(r.installs.map((i) => i.number), [931, 932, 933, 934, 935])
})

test('a report on one install makes the next waiting install the current row', async () => {
  const other = 'https://github.com/vanoorschot-dev/link-pilot/blob/master/docs/other-runbook.md'
  const rows = async (comments, runbookOf) => {
    const r = await readInstallItems({ comments, runbookOf })
    const snapshot = { repos: [r] }
    const owner = buildFeed('owner', { snapshot, usage: null, health: null, now: NOW })
    const pub = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
    assert.doesNotThrow(() => assertNoPrivateNames(pub, snapshot))
    // the public feed only counts the rows, as before
    assert.deepEqual(pub.waiting, [])
    assert.deepEqual(pub.held, [])
    assert.equal(pub.stats.waiting, owner.stats.waiting)
    assert.doesNotMatch(JSON.stringify(pub), /Installed|runbook|link-pilot#93/)
    return { waiting: owner.waiting.map((w) => w.title.split(' — ')[0]), held: owner.held.map((h) => h.text) }
  }
  // Two waiting installs of different runbooks: the one that got in first is his.
  const separate = (n) => (n === 931 ? RUNBOOK : other)
  assert.deepEqual(await rows({ 931: [], 932: [] }, separate), {
    waiting: ['Desktop session: install link-pilot#931 by hand'],
    held: ['install link-pilot#932: waits for link-pilot#931 to be installed first']
  })
  assert.deepEqual(await rows({ 931: [byMe('Installed.')], 932: [] }, separate), { waiting: ['Desktop session: install link-pilot#932 by hand'], held: [] })
  // Two of the same runbook are one row; his report on the first leaves the second.
  assert.deepEqual((await rows({ 931: [], 932: [] })).waiting, ['Desktop session: install link-pilot#932 and link-pilot#931 by hand'])
  assert.deepEqual(await rows({ 931: [byMe('Installed.')], 932: [] }), { waiting: ['Desktop session: install link-pilot#932 by hand'], held: [] })
})

test('a label event not on the last page of events leaves the label time unknown', async () => {
  // The fake's getNewest gives only the last page: other events, no label.
  const r = await readOneIssue({ events: [{ event: 'assigned', created_at: ago(3) }], comments: [{ user: { login: 'SebastiaanvanOorschot' }, created_at: ago(2) }] })
  assert.equal(r.conversations[0].labelAt, null)
  assert.equal(r.conversations[0].ownerAnsweredAt, ago(2))
})

// An open pull request in link-pilot that says it closes #905.
const openPr = (number, login, headOwner) => ({ number, state: 'open', title: 'T', html_url: `u${number}`, created_at: ago(9), updated_at: ago(9), draft: false, body: 'Closes #905', user: { login }, head: { label: `${headOwner}:b1`, sha: `s${number}`, repo: { owner: { login: headOwner } } } })
const asLabelled = (pr) => ({ number: pr.number, title: pr.title, html_url: pr.html_url, created_at: pr.created_at, pull_request: {} })

test("the author decides whose pull request it is, not the head branch", async () => {
  // Anyone can open a pull request from a branch of the bot's public fork.
  const fromBotFork = openPr(911, 'stranger', 'vanoorschot-assistant')
  const r = await readOneIssue({
    pulls: [fromBotFork, openPr(912, 'vanoorschot-assistant', 'vanoorschot-assistant'), openPr(913, 'SebastiaanvanOorschot', 'vanoorschot-dev')],
    alsoLabelled: [asLabelled(fromBotFork)]
  })
  const team = Object.fromEntries(r.conversations.filter((c) => c.kind === 'pr').map((c) => [c.number, c.fromTeam]))
  assert.deepEqual(team, { 911: false, 912: true, 913: true })
})

test("a stranger's pull request from the bot's fork does not take over the issue's line", async () => {
  const r = await readOneIssue({
    comments: [byBot(handOffWith(goodLink), 20)],
    events: [{ event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(30) }],
    pulls: [openPr(911, 'stranger', 'vanoorschot-assistant')]
  })
  const { lines } = nextSteps([r])
  assert.deepEqual(lines.map((l) => [l.action, l.item.number, l.item.compare?.url]), [['open', 905, goodLink]])
})

test("an unlabelled pull request by someone else is not read further", async () => {
  const calls = []
  const r = await readOneIssue({ pulls: [openPr(911, 'stranger', 'stranger'), openPr(912, 'vanoorschot-assistant', 'vanoorschot-assistant')], calls })
  assert.deepEqual(r.conversations.map((c) => c.number), [905, 912])
  assert.equal(calls.some((p) => /\/(pulls|issues)\/911\//.test(p)), false)
  assert.ok(calls.some((p) => p.includes('/pulls/912/reviews')))
})

test('a compare link must compare a branch of the bot', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...stranger:assistant:x', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...Vanoorschot-Assistant:assistant:x', assistant, BOT).head, 'vanoorschot-assistant:x')
})

test('a long run of dots does not make the compare link search slow', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  const body = `https://github.com/vanoorschot-dev/assistant/compare/${'.'.repeat(60000)}`
  const start = performance.now()
  assert.equal(compareLinkIn(body, assistant, BOT), null)
  assert.ok(performance.now() - start < 100)
})

test('a pull request body names the issues it closes', () => {
  const desk = { fullName: 'vanoorschot-dev/agent-desk', owner: 'vanoorschot-dev', name: 'agent-desk' }
  const body = 'Closes vanoorschot-dev/assistant#901. Fixes #3, resolved: https://github.com/SebastiaanvanOorschot/HobbyHub/issues/7\nSee #9'
  assert.deepEqual(closedBy(body, desk), ['vanoorschot-dev/assistant#901', 'vanoorschot-dev/agent-desk#3', 'sebastiaanvanoorschot/hobbyhub#7'])
  assert.deepEqual(closedBy(null, desk), [])
})

test('a public repo has no builder', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([[`${base}/`, []], [base, { private: false }]])
  const r = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  assert.equal(r.builder, null)
  assert.deepEqual(r.recentMerged, [])
})

// The PA status repo with Sebastiaan's "PA status" issue #40 (body `body`),
// a stranger's issue with the same title (#41), and a plain task (#42).
// `labelled`, `events` and `comments` answer those reads; `mine` adds more
// of his open issues.
function readDesk({ body = `PA last active: ${ago(5).replace('.000Z', 'Z')}`, labelled = [], events = [], comments = [], mine = [] } = {}) {
  const base = '/repos/vanoorschot-dev/agent-desk'
  const issue = (number, title, login, over = {}) => ({ number, state: 'open', title, body: '', html_url: `u${number}`, user: { login }, created_at: ago(600), updated_at: ago(5), labels: [], ...over })
  const status = issue(40, 'PA status', 'SebastiaanvanOorschot', { body })
  const strangers = issue(41, 'PA status', 'stranger', { body: `PA last active: ${ago(1)}` })
  const task = issue(42, 'A task', 'SebastiaanvanOorschot')
  const gh = fakeGh([
    [`${base}/issues?state=open&creator=SebastiaanvanOorschot`, [status, task, ...mine]],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, labelled],
    [`${base}/issues?state=all&labels=needs-install`, []],
    [`${base}/issues/40/comments`, comments],
    [`${base}/issues/`, []],
    [`${base}/issues`, [status, strangers, task, ...mine]],
    [`${base}/events`, events],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  return readRepo(gh, 'vanoorschot-dev/agent-desk', cfg, NOW)
}

test('the PA status repo: the last active time from his "PA status" issue', async () => {
  const r = await readDesk()
  assert.deepEqual(r.paStatus, { numbers: [40], lastActiveAt: ago(5) })
  // read only in the PA status repo
  const other = await readRepo(fakeGh([['/repos/SebastiaanvanOorschot/HobbyHub/', []], ['/repos/SebastiaanvanOorschot/HobbyHub', { private: false }]]), 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  assert.equal(other.paStatus, null)
})

test('the PA status issue is no task, no row and no activity line; a stranger\'s issue of that title is', async () => {
  const events = [
    { id: 'e1', type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 40, title: 'PA status' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(9) },
    { id: 'e2', type: 'IssueCommentEvent', payload: { issue: { number: 40 } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(8) },
    { id: 'e3', type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 42, title: 'A task' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(7) }
  ]
  const labelled = [{ number: 40, title: 'PA status', html_url: 'u40', created_at: ago(600) }]
  const r = await readDesk({ events, labelled })
  assert.deepEqual(r.openTasks.map((t) => t.number).sort(), [41, 42])
  assert.deepEqual(r.conversations, [])
  assert.deepEqual(r.activity.map((a) => a.text), ['created agent-desk#42 — A task'])
})

test('the PA status: only the body counts, and two of his issues are none', async () => {
  // the line only in a comment
  const comments = [{ user: { login: 'SebastiaanvanOorschot' }, body: `PA last active: ${ago(1)}`, created_at: ago(1) }]
  assert.equal((await readDesk({ body: 'Kept by the PA.', comments })).paStatus.lastActiveAt, null)
  // a second "PA status" of his: neither counts, both stay off the desk
  const second = { number: 43, state: 'open', title: 'PA status', body: `PA last active: ${ago(1)}`, html_url: 'u43', user: { login: 'SebastiaanvanOorschot' }, created_at: ago(60), updated_at: ago(1), labels: [] }
  const r = await readDesk({ mine: [second] })
  assert.deepEqual(r.paStatus, { numbers: [40, 43], lastActiveAt: null })
  assert.deepEqual(r.openTasks.map((t) => t.number).sort(), [41, 42])
})

test('a merged pull request becomes a short conversation', async () => {
  const gh = fakeGh([
    ['/repos/vanoorschot-dev/link-pilot/pulls/8/reviews', [
      { state: 'CHANGES_REQUESTED', body: 'Fix step 3\nmore', submitted_at: ago(50), user: { login: 'vanoorschot-assistant' } },
      { state: 'APPROVED', body: '', submitted_at: ago(40), user: { login: 'vanoorschot-assistant' } },
      { state: 'PENDING', user: { login: 'vanoorschot-assistant' } }
    ]],
    ['/repos/vanoorschot-dev/link-pilot/issues/8/comments', [{ body: 'x'.repeat(300), created_at: ago(45), user: { login: 'SebastiaanvanOorschot' } }, { body: 'hi', created_at: ago(44), user: { login: 'stranger' } }]]
  ])
  const pr = { number: 8, title: 'Firewall check', html_url: 'u8', created_at: ago(70), merged_at: ago(30), user: { login: 'SebastiaanvanOorschot' }, head: { sha: 'pa1' }, merged_by: { login: 'SebastiaanvanOorschot' } }
  const t = await readThread(gh, priv, pr, cfg, new Set(['pa1']))
  assert.deepEqual(t.messages.map((m) => m.role), ['pa', 'reviewer', 'me', 'reviewer', 'me'])
  assert.equal(t.messages[1].text, 'Fix step 3')
  assert.equal(t.messages[3].text, 'Approves.')
  assert.ok(t.messages[2].text.length <= 160)
  assert.equal(t.messages.at(-1).generic, 'Merges. Nothing ships without this step.')
})

test("the story of someone else's pull request from the bot's fork: its opening is nobody's on the team", async () => {
  const gh = fakeGh([
    ['/repos/SebastiaanvanOorschot/HobbyHub/pulls/6/reviews', []],
    ['/repos/SebastiaanvanOorschot/HobbyHub/issues/6/comments', [{ body: 'Thanks', created_at: ago(20), user: { login: 'SebastiaanvanOorschot' } }]]
  ])
  const pr = { number: 6, title: 'A stranger title', html_url: 'u6', created_at: ago(30), merged_at: ago(10), user: { login: 'stranger' }, head: { sha: 's6', repo: { owner: { login: BOT } } }, merged_by: { login: 'SebastiaanvanOorschot' } }
  const t = await readThread(gh, pub, pr, cfg, new Set())
  assert.equal(t.fromTeam, false)
  // the opening line is the stranger's: not the assistant's, so not told
  assert.deepEqual(t.messages.map((m) => [m.role, m.fromTeam, m.text]), [['me', true, 'Thanks'], ['me', true, 'Merged.']])
})

test("someone else's pull request from the bot's fork, or with the PA's email, is not the team's work", async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const fromBotFork = { number: 11, state: 'open', title: 'A stranger title', html_url: 'u11', user: { login: 'stranger' }, created_at: ago(9), updated_at: ago(1), draft: false, head: { label: `${BOT}:b1`, sha: 's11', repo: { owner: { login: BOT } } } }
  const gh = fakeGh([
    [`${base}/events`, [{ id: 'e1', type: 'PullRequestEvent', payload: { action: 'opened', number: 11 }, actor: { login: 'stranger' }, created_at: ago(2) }]],
    [`${base}/pulls`, [fromBotFork]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const r = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  // not the assistant's task, and no activity line for it
  assert.deepEqual(r.openTasks.map((t) => [t.number, t.by, t.fromTeam]), [[11, 'stranger', false]])
  assert.deepEqual(r.activity, [])
  // nor a Secretary's or Merge row on the owner's side
  assert.deepEqual(r.conversations, [])

  // While the Secretary works, the public status and tile don't claim it.
  const events = createEventStore()
  events.apply({ kind: 'doorbell_rang', session: null, agentType: null, repo: null, at: ago(1), data: {} })
  const feed = buildFeed('public', { snapshot: { repos: [r] }, usage: null, health: null, agents: events.view(NOW), now: NOW })
  assert.equal(feed.status.text, '1 agent working')
  assert.deepEqual(feed.map.groups[0].repos[0].tasks, [{ text: 'a pull request from someone else', status: 'in review', state: 'idle' }])

  // A stranger's commits may carry the PA's email too: not the PA's work.
  const prs = new Map([[12, { title: 'T', author: 'stranger', headSha: 'pa1' }]])
  const opened = { type: 'PullRequestEvent', payload: { action: 'opened', number: 12 }, actor: { login: 'stranger' }, created_at: ago(2) }
  assert.equal(describeEvent(opened, pub, cfg, new Set(['pa1']), prs), null)
})

// --- installs through the VM 100 updater ---------------------------------------

const MERGE = 'c'.repeat(40)
const UPDATER_FILE = 'projects/agent-factory/results/doorbell/secretary-doorbell'
const UPDATER_RUNBOOK = 'https://github.com/vanoorschot-dev/assistant/blob/master/docs/runbook.md#step-20'
const MERGE_HERE = 'Merge here: https://github.com/vanoorschot-dev/assistant/pull/950'
// The bot's hand-off for an install through the updater; `lines` replaces
// the lines after READY TO MERGE.
const updaterHandOff = (lines = [MERGE_HERE, 'Docs: none, because it is a test', `Install: ${UPDATER_RUNBOOK}`, 'Install by: updater']) => [READY, ...lines].join('\n')
const mergedPr = (over = {}) => ({ number: 950, merged_at: ago(30), merge_commit_sha: MERGE, body: 'Closes #901', changed_files: 3, ...over })
const updaterFiles = [{ filename: UPDATER_FILE }, { filename: 'docs/decisions.md', status: 'modified' }, { filename: 'projects/agent-factory/results/doorbell/test_secretary_doorbell.py' }]

// readRepo of one repo with one merged install item #901 (an issue, unless
// `item` says otherwise), whose comments are `comments`; `pr`, `files` and
// `pulls` are what GitHub answers for its pull request (an Error: GitHub
// fails); `warnings` collects what is logged. Returns the item's `updater`.
async function updaterOf({ fullName = 'vanoorschot-dev/assistant', item = {}, comments = [byBot(updaterHandOff(), 40)], pr = mergedPr(), files = updaterFiles, pulls = [], warnings = [] } = {}) {
  const base = `/repos/${fullName}`
  const answer = (value) => () => {
    if (value instanceof Error) throw value
    return value
  }
  const gh = fakeGh([
    [`${base}/issues?state=all&labels=needs-install`, [{ number: 901, state: 'closed', title: 'Updater change', html_url: 'u901', created_at: ago(900), closed_at: ago(30), ...item }]],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, []],
    [`${base}/issues/901/comments`, comments],
    [`${base}/issues/901/events`, [{ event: 'labeled', label: { name: 'needs-install' }, created_at: ago(35) }]],
    [`${base}/pulls/950/files`, answer(files)],
    [`${base}/pulls/950`, answer(pr)],
    [`${base}/pulls/901/files`, answer(files)],
    [`${base}/pulls/901`, answer(pr)],
    [`${base}/pulls?head=`, pulls],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, fullName, cfg, NOW, { warn: (m) => warnings.push(m) })
  return r.installs[0].updater
}

test('an install through the updater: every condition holds', async () => {
  assert.deepEqual(await updaterOf(), { mergeCommit: MERGE })
  // a pull request with the label is its own pull request
  assert.deepEqual(await updaterOf({ item: { pull_request: { merged_at: ago(30) } }, pr: mergedPr({ number: 901, body: '' }) }), { mergeCommit: MERGE })
  // without a "Merge here:" line, the pull request from the branch of the compare link
  const compareLink = 'https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:updater-change?quick_pull=1&title=Change&body=Closes+%23901'
  const viaCompare = updaterHandOff(['Docs: none, because it is a test', `Install: ${UPDATER_RUNBOOK}`, 'Install by: updater', 'Open the pull request here', compareLink])
  assert.deepEqual(await updaterOf({ comments: [byBot(viaCompare)], pulls: [{ number: 949, merged_at: null }, { number: 950, merged_at: ago(30) }] }), { mergeCommit: MERGE })
  // two merged from that branch: which one is not clear
  assert.equal(await updaterOf({ comments: [byBot(viaCompare)], pulls: [{ number: 950, merged_at: ago(30) }, { number: 948, merged_at: ago(90) }] }), null)
})

test('condition 1: only an item in the updater repo', async () => {
  assert.equal(await updaterOf({ fullName: 'vanoorschot-dev/link-pilot' }), null)
})

test('condition 2: "Install by: updater" directly below "Install:", in the bot\'s newest hand-off only', async () => {
  const lines = (installBy) => updaterHandOff([MERGE_HERE, `Install: ${UPDATER_RUNBOOK}`, ...installBy])
  const cases = {
    'no line': [byBot(lines([]))],
    'not directly below': [byBot(lines(['', 'Install by: updater']))],
    'more on the line': [byBot(lines(['Install by: updater, please']))],
    'another case': [byBot(lines(['install by: updater']))],
    'only above the Install line': [byBot(updaterHandOff([MERGE_HERE, 'Install by: updater', `Install: ${UPDATER_RUNBOOK}`]))],
    // the line from someone else's comment, also a whole hand-off by them, or by Sebastiaan
    "a stranger's comment": [byBot(lines([]), 40), { user: { login: 'stranger' }, body: updaterHandOff(), created_at: ago(20) }],
    "Sebastiaan's comment": [byBot(lines([]), 40), byMe(updaterHandOff(), 20)],
    // only the bot's newest hand-off counts
    'an older hand-off': [byBot(updaterHandOff(), 60), byBot(lines([]), 40)],
    // a bot comment that is no hand-off doesn't count
    'no hand-off': [byBot(`Install: ${UPDATER_RUNBOOK}\nInstall by: updater`)]
  }
  for (const [name, comments] of Object.entries(cases)) assert.equal(await updaterOf({ comments }), null, name)
  // a later bot comment that is no hand-off leaves the newest hand-off as it is
  assert.deepEqual(await updaterOf({ comments: [byBot(updaterHandOff(), 60), byBot('Thanks.', 10)] }), { mergeCommit: MERGE })
  // a line that ends in "\r\n" is the same line
  assert.deepEqual(await updaterOf({ comments: [byBot(updaterHandOff().replaceAll('\n', '\r\n'))] }), { mergeCommit: MERGE })
})

test('condition 3: the merged pull request and its merge commit, from GitHub', async () => {
  const cases = {
    'not merged': { pr: mergedPr({ merged_at: null }) },
    'no merge commit': { pr: mergedPr({ merge_commit_sha: null }) },
    'a short merge commit': { pr: mergedPr({ merge_commit_sha: 'c'.repeat(7) }) },
    'closes another issue': { pr: mergedPr({ body: 'Closes #902' }) },
    'GitHub did not answer': { pr: new Error('GitHub answered 502') },
    'Merge here in another repo': { comments: [byBot(updaterHandOff(['Merge here: https://github.com/vanoorschot-dev/webserver/pull/950', `Install: ${UPDATER_RUNBOOK}`, 'Install by: updater']))] },
    'no pull request named': { comments: [byBot(updaterHandOff([`Install: ${UPDATER_RUNBOOK}`, 'Install by: updater']))] }
  }
  for (const [name, over] of Object.entries(cases)) assert.equal(await updaterOf(over), null, name)
  // a failed read is logged with the item and GitHub's answer, nothing more
  const warnings = []
  await updaterOf({ pr: new Error('GitHub /repos/vanoorschot-dev/assistant/pulls/950 answered 502'), warnings })
  assert.deepEqual(warnings, ['agent-desk: assistant#901: could not check the install through the updater, so by hand: GitHub /repos/vanoorschot-dev/assistant/pulls/950 answered 502'])
  // a check that simply fails is no error and logs nothing
  const quiet = []
  await updaterOf({ pr: mergedPr({ merged_at: null }), warnings: quiet })
  assert.deepEqual(quiet, [])
})

test('condition 4: the pull request changed only files the updater may install', async () => {
  const cases = {
    'another file': [...updaterFiles, { filename: 'projects/agent-factory/results/doorbell/install.sh' }],
    'the file name elsewhere': [{ filename: 'scripts/secretary-doorbell' }],
    'a test elsewhere': [{ filename: 'projects/agent-factory/results/test_doorbell.py' }],
    'a test in a folder below': [{ filename: 'projects/agent-factory/results/doorbell/sub/test_x.py' }],
    'renamed from another file': [{ filename: 'docs/old-script.md', previous_filename: 'scripts/run.sh', status: 'renamed' }],
    'no name': [{}],
    // a runbook can carry a step by hand: no .md file named runbook…, nor one in a runbook… folder
    'a runbook': [{ filename: UPDATER_FILE }, { filename: 'projects/x/results/y/runbook.md' }],
    'a runbook with more in its name': [{ filename: 'docs/runbook-install.md' }],
    'a runbook at the top': [{ filename: 'Runbook.md' }],
    'in a runbook folder': [{ filename: 'docs/runbooks/vm-100.md' }],
    'renamed from a runbook': [{ filename: 'docs/old-steps.md', previous_filename: 'docs/runbook.md', status: 'renamed' }]
  }
  for (const [name, files] of Object.entries(cases)) assert.equal(await updaterOf({ files, pr: mergedPr({ changed_files: files.length }) }), null, name)
  // a list shorter than GitHub's own count may be cut off: refused
  assert.equal(await updaterOf({ pr: mergedPr({ changed_files: 4 }) }), null)
  assert.equal(await updaterOf({ pr: mergedPr({ changed_files: undefined }) }), null)
  assert.equal(await updaterOf({ files: new Error('GitHub answered 500') }), null)
  // renamed between allowed files, and a removed one, are fine
  const renamed = [{ filename: 'docs/new.md', previous_filename: 'docs/old.md', status: 'renamed' }, { filename: UPDATER_FILE, status: 'removed' }]
  assert.deepEqual(await updaterOf({ files: renamed, pr: mergedPr({ changed_files: 2 }) }), { mergeCommit: MERGE })
  // "runbook" only counts at the start of a name: other .md files are fine
  const notRunbooks = [{ filename: 'docs/my-runbook.md' }, { filename: 'projects/x/notes-runbook/notes.md' }]
  assert.deepEqual(await updaterOf({ files: notRunbooks, pr: mergedPr({ changed_files: 2 }) }), { mergeCommit: MERGE })
})

test('the installed commit contains the merge commit only when GitHub compares it ahead or identical', async () => {
  const INSTALLED = 'b'.repeat(40)
  const asked = []
  const gh = (status) => ({
    get: async (path, owner) => {
      asked.push([path, owner])
      return { status, ahead_by: 1 }
    }
  })
  assert.equal(await commitContains(gh('ahead'), 'vanoorschot-dev/assistant', MERGE, INSTALLED), true)
  assert.equal(await commitContains(gh('identical'), 'vanoorschot-dev/assistant', MERGE, INSTALLED), true)
  assert.equal(await commitContains(gh('behind'), 'vanoorschot-dev/assistant', MERGE, INSTALLED), false)
  assert.equal(await commitContains(gh('diverged'), 'vanoorschot-dev/assistant', MERGE, INSTALLED), false)
  assert.deepEqual(asked[0], [`/repos/vanoorschot-dev/assistant/compare/${MERGE}...${INSTALLED}?per_page=1`, 'vanoorschot-dev'])
  // anything but two full commits isn't even asked
  asked.length = 0
  assert.equal(await commitContains(gh('ahead'), 'vanoorschot-dev/assistant', 'master', INSTALLED), false)
  assert.equal(await commitContains(gh('ahead'), 'vanoorschot-dev/assistant', MERGE, null), false)
  assert.deepEqual(asked, [])
  await assert.rejects(commitContains({ get: async () => { throw new Error('GitHub answered 404') } }, 'vanoorschot-dev/assistant', MERGE, INSTALLED), /404/)
})

test('installByUpdaterIn reads the line below the first Install line', () => {
  assert.equal(installByUpdaterIn(updaterHandOff()), true)
  assert.equal(installByUpdaterIn(`**Install:** <${UPDATER_RUNBOOK}>\nInstall by: updater`), true)
  assert.equal(installByUpdaterIn('Install by: updater'), false)
  assert.equal(installByUpdaterIn(null), false)
})
