// Builds the two feeds the page reads (format: HobbyHub docs/agent-desk-feed.md).
// Everything private goes through `priv()`. The public feed shows only the
// bot's and Sebastiaan's own titles, and leaves out any single item that
// would still name a private repo. It is checked at the end for any private
// repo name. If one slipped through, the previous safe feed (or, right after
// a start, the starting feed) is served rather than a leak.

import { FROM_OTHERS, itemKey } from './github.js'
import { isOk } from './healthchecks.js'
import { paActiveUntil, paIsWorking, paLastActive } from './pa.js'
import { AGENT_ROLE_COUNT, FLOW, SUBAGENT_ROLES } from './roles.js'
import { UNKNOWN as UNKNOWN_VM_UPDATE } from './vmupdate.js'
import { countsAsWaiting, nextSteps } from './waiting.js'

export function since(iso, now) {
  if (!iso) return ''
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// "01:07" in Sebastiaan's time zone.
export function clock(iso, timeZone) {
  return new Date(iso).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
}

const NO_NEWS = 'No news'
const STARTING = 'the desk is starting'
const NO_STORY = { title: 'no finished task yet this week', url: null, messages: [] }
const WAITING_SHOWN = 5

// The status line of a role from the agent events.
function roleStatus(role, busyText, now) {
  if (role.state === 'working') return busyText
  if (role.state === 'stale') return `No sign of life for ${since(role.lastSignOfLifeAt, now)}`
  return role.since ? `idle ${since(role.since, now)}` : NO_NEWS
}

// The Secretary's tile: at work, queued (Sebastiaan answered, the next
// doorbell run picks it up), no sign of life, the last run failed, or idle.
// Queued is idle with its own status line: the page knows no other states
// than working, idle, waiting and stale.
// `queue` is `{ since, text }` while an answer waits for the next run.
function secretaryTile(assistant, { lastRunResult, queue }, now) {
  if (assistant.state === 'working') return { state: 'working', since: assistant.since, status: 'working' }
  if (queue) return { state: 'idle', since: queue.since, status: queue.text }
  if (lastRunResult === 'failed' && assistant.state === 'idle') return { state: 'idle', since: assistant.since, status: 'Last run failed' }
  return { state: assistant.state, since: assistant.since, status: roleStatus(assistant, 'working', now) }
}

// The PA's state and since (src/pa.js): working until 20 minutes after its
// last active time, then idle since the later of that end and its last
// commit. Only times: never anything from the PA status issue's text.
function paState(repos, now) {
  const lastActiveAt = paLastActive(repos)
  if (paIsWorking(lastActiveAt, now)) return { state: 'working', since: lastActiveAt }
  const lastCommitAt = repos.map((r) => r.paLastAt).filter(Boolean).sort().at(-1) ?? null
  const idleSince = [lastCommitAt, paActiveUntil(lastActiveAt, now)].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null
  return { state: 'idle', since: idleSince }
}

// The card the Secretary is working on, as `{ repo, number }`: the only card
// In progress on the board that doesn't wait for Sebastiaan's answer (no
// waiting label). Only a card in a watched repo counts, as only there the
// label is known. None, or more than one: null, and no card is named. An
// open issue by the bot is not enough: it may wait for nobody's work.
function currentCard(repos, board) {
  const watched = new Map(repos.map((r) => [r.repo.fullName.toLowerCase(), r.repo]))
  const labelled = new Set(repos.flatMap((r) => r.conversations.filter((c) => c.labelled).map((c) => itemKey(r.repo.fullName, c.number))))
  // An item key is "owner/name#12", lower case (board.js).
  const repoOf = (key) => key.slice(0, key.lastIndexOf('#'))
  const cards = (board?.inProgress ?? []).filter((key) => watched.has(repoOf(key)) && !labelled.has(key))
  if (cards.length !== 1) return null
  const [key] = cards
  return { repo: watched.get(repoOf(key)), number: Number(key.slice(key.lastIndexOf('#') + 1)) }
}

const ref = (item) => `${item.repo.name}#${item.number}`

// Where a green pull request's verdicts are: the issue of its first closing
// reference, the one the review gate reads; without one, the pull request.
// A green gate only says a hand-off was written, not what the verdicts say.
function verdictsOn(pr) {
  const key = pr.closes[0]
  if (!key) return 'the pull request'
  const [fullName, number] = key.split('#')
  const name = fullName === pr.repo.fullName.toLowerCase() ? pr.repo.name : fullName.split('/').pop()
  return `${name}#${number}`
}

// The issues an install line is for: its item, and those it also covers.
const installRefs = (line) => [line.item, ...line.also].map(ref).join(' and ')

// The row of each next step. A step without a link has no button
// (`url` and `action` null): the desk never makes a link up itself.
const STEPS = {
  // Without the gate, the hand-off (`line.handOff`) whose reviewed commit is
  // the head brought it here, and its item holds the verdicts. The desk reads
  // GitHub only now and then, so the row names that commit to compare.
  merge: (item, line) => {
    const why = line.handOff
      ? `${item.repo.name} has no review gate · check the verdicts on ${ref(line.handOff)} first · merge only if the newest commit is ${line.handOff.reviewedSha.slice(0, 7)}`
      : `review-gate green · check the verdicts on ${verdictsOn(item)} first`
    return {
      title: `Merge PR ${ref(item)} — ${item.title}`,
      meta: `${why}${item.draft ? ' · a draft: click Ready for review, then merge' : ''}`,
      url: item.url,
      action: 'Merge'
    }
  },
  open: (item) => ({
    title: `Open the pull request for ${ref(item)} — ${item.title}`,
    meta: item.compare.url ? 'handed off, no pull request yet' : 'handed off, but the hand-off has no link to open the pull request',
    url: item.compare.url,
    action: item.compare.url ? 'Open PR' : null
  }),
  // The step's own words from the hand-off, as the title. A second button,
  // `lookFirst`, only when the hand-off gives a picture for this step's pull
  // request (readRepo checks the link).
  step: (item, line) => ({
    title: line.step.text,
    meta: `step ${line.step.number} of ${line.steps} in the hand-off on ${ref(item)} — ${item.title}`,
    url: line.step.url,
    action: line.step.url ? 'Open' : null,
    ...(line.step.lookFirst ? { lookFirst: line.step.lookFirst } : {})
  }),
  answer: (item) => ({
    title: `Answer ${ref(item)} — ${item.botFirstLine || item.title}`,
    meta: item.botFirstLine ? item.title : 'the agents need your answer',
    url: item.botCommentUrl ?? item.url,
    action: 'Answer'
  }),
  // By hand, what ends the row is his report, after which the Secretary
  // takes the install label off. Any report starting with "Installed" ends
  // it, so a failed install is reported as "Install failed", which leaves the
  // row. Through the updater, the updater's state ends it (buildFeed); until
  // then the updater waits for his passkey, and that row has no button: the
  // approval is in the updater's message, never on the desk. A version the
  // updater put back is never asked again: that row sends him to the runbook.
  install: (item, line) => {
    if (line.by === 'updater' && line.putBack) {
      return {
        title: `VM 100 updater: install ${installRefs(line)} — ${item.title}`,
        meta: 'the VM 100 updater put this version back and will not ask for it again; see the runbook',
        url: item.runbook,
        action: item.runbook ? 'Runbook' : null
      }
    }
    if (line.by === 'updater') {
      return {
        title: `VM 100 updater: install ${installRefs(line)} — ${item.title}`,
        meta: 'goes through the VM 100 updater: it waits for your passkey approval in its message; the row leaves once the updater reports it installed',
        url: null,
        action: null
      }
    }
    return {
      title: `Desktop session: install ${installRefs(line)} by hand — ${item.title}`,
      meta: `${item.runbook ? 'install it on the VM, then' : 'no runbook step named in the hand-off; when installed,'} post your report starting with "Installed" (or "Install failed" if it didn't work) on ${installRefs(line)}`,
      url: item.runbook,
      action: item.runbook ? 'Runbook' : null
    }
  },
  card: (item) => ({
    title: `Look at ${ref(item)}: handed off, but the desk can't tell your step`,
    meta: item.title,
    url: item.url,
    action: 'Card'
  }),
  drag: (item) => ({
    title: `Drag ${ref(item)} to Ready — ${item.title}`,
    meta: 'top of Backlog, nothing open blocks it',
    url: item.boardUrl,
    action: 'Board'
  })
}

// The install items of repo `r` still to do. One recorded as done through
// the updater leaves, whatever the live state says. Each other item gets
// `updaterWait`: what the updater does with it (`passkey` or `put_back`)
// while it goes through the updater, else null: by hand, with his
// "Installed" report as before, also while the state is unknown or GitHub
// didn't answer.
function installsLeft(r, isUpdaterDone, updaterWaits) {
  return (r.installs ?? [])
    .filter((i) => !isUpdaterDone(r.repo.fullName, i))
    .map((i) => ({ ...i, updaterWait: (i.updater && updaterWaits.get(i.updater.mergeCommit)) || null }))
}

// One row of "your next step" (owner only).
function nextStepItem(line) {
  const row = STEPS[line.action](line.item, line)
  const closes = line.closes.length ? ` · closes ${line.closes.map(ref).join(', ')}` : ''
  return { kind: line.action, ...row, meta: `${row.meta}${closes}`, at: line.at }
}

// What a held line would have asked of him, for the Secretary's list.
const HELD = {
  merge: (line) => `merge PR ${ref(line.item)}`,
  open: (line) => `open the pull request for ${ref(line.item)}`,
  step: (line) => `step ${line.step.number} of ${line.steps} on ${ref(line.item)}`,
  install: (line) => `install ${installRefs(line)}`,
  card: (line) => `look at ${ref(line.item)}`
}

// One line of what waits under the Secretary (owner only).
const heldItem = (line) => ({ text: `${HELD[line.action](line)}: ${line.reason}`, at: line.at, url: line.item.url })

// Public names for Healthchecks checks; first match wins.
const HEALTH_NAMES = [
  [/web/i, 'web'],
  [/agent/i, 'agents'],
  [/builder/i, 'builder'],
  [/alert/i, 'alerts'],
  [/pve|host|heartbeat/i, 'host']
]

// Two checks can still end up with the same public name; number them then,
// so the page never shows the same tile name twice.
function publicCheckNames(names) {
  const base = names.map((n) => HEALTH_NAMES.find(([re]) => re.test(n))?.[1] ?? 'server')
  const seen = new Map()
  return base.map((b) => {
    const count = (seen.get(b) ?? 0) + 1
    seen.set(b, count)
    return count === 1 ? b : `${b} ${count}`
  })
}

// One agent event as a line for `recent`. `where` is the repo as the viewer
// may see it, or null.
function describeAgentEvent(e, where) {
  const inRepo = where ? ` in ${where}` : ''
  const lines = {
    session_start: ['assistant', `started a session${inRepo}`],
    session_end: ['assistant', 'ended a session'],
    stop: ['assistant', 'finished a turn'],
    doorbell_rang: ['doorbell', 'rang: work on GitHub'],
    doorbell_done: ['doorbell', e.data?.result === 'failed' ? 'run failed' : 'run finished']
  }
  if (e.kind === 'subagent_start') return { who: e.agentType, text: `${SUBAGENT_ROLES.find((r) => r.id === e.agentType).started}${inRepo}` }
  if (e.kind === 'subagent_stop') return { who: e.agentType, text: `finished${inRepo}` }
  const [who, text] = lines[e.kind]
  return { who, text }
}

const NO_AGENTS = { roles: {}, lastRunResult: null, recent: [], limits: null }

// `onLeftOut(key)` hears of each public item left out because it would still
// name a private repo, so the collector can log it.
// `isUpdaterDone(fullName, item)` says whether an install is recorded as
// done through the VM 100 updater (src/updaterdone.js). The owner feed also
// gets `vmUpdate`, the update state as the store's view gives it, and
// `updaterWaits`, per merge commit the updater hasn't installed yet what it
// does with it (the collector's updaterWaits).
export function buildFeed(viewer, { snapshot, usage, health, agents = NO_AGENTS, isUpdaterDone = () => false, vmUpdate = UNKNOWN_VM_UPDATE, updaterWaits = new Map(), timeZone = 'UTC', now = Date.now(), onLeftOut = () => {} }) {
  const owner = viewer === 'owner'
  const priv = (real, hidden, isPrivate = true) => (owner || !isPrivate ? real : hidden)
  const repos = snapshot?.repos ?? []
  // A public repo's own text (a title, a branch) may name a private repo,
  // or a repo that hasn't loaded yet: then it is private too.
  const namesPrivate = (text) => namesPrivateRepo(text, snapshot)
  // A public repo whose own name names a private one is shown as private.
  const hidden = (repo) => repo.private || namesPrivate(repo.name)
  // A repo we don't know as public counts as private: the safe side.
  const knownPublic = new Set(repos.filter((r) => !hidden(r.repo)).flatMap((r) => [r.repo.name, r.repo.fullName]))
  const repoLabel = (name) => (owner || knownPublic.has(name) ? name.split('/').pop() : null)
  // The public feed leaves out an item that would still name a private repo,
  // rather than stop the whole feed.
  const shown = (key, publicItem) => {
    if (owner || !namesPrivate(JSON.stringify(publicItem))) return true
    onLeftOut(key)
    return false
  }

  // --- Sebastiaan's next steps -------------------------------------------------
  const stepRepos = repos.map((r) => ({ ...r, installs: installsLeft(r, isUpdaterDone, owner ? updaterWaits : new Map()) }))
  const { lines: waitingLines, queued, fixing: fixingLines, held: heldLines } = nextSteps(stepRepos, snapshot?.board)
  const waitingFor = waitingLines.filter(countsAsWaiting)
  const queuedRefs = queued.map((q) => `${q.repo.name}#${q.number} (${clock(q.at, timeZone)})`)
  // The time of his answer is owner-only, like its text.
  const queue = queued.length
    ? {
        since: priv(queued[0].at, null),
        text: priv(
          `queued: your ${queued.length === 1 ? 'comment' : 'comments'} on ${queuedRefs.join(', ')}, starts at the next doorbell run`,
          `queued: ${queued.length === 1 ? 'an answer' : `${queued.length} answers`} from Sebastiaan, starts at the next doorbell run`
        )
      }
    : null

  // --- who is doing what -------------------------------------------------
  // The Secretary and its subagents come from the agent events.
  const role = (id) => agents.roles[id] ?? { state: 'idle', since: null, lastSignOfLifeAt: null }
  const assistant = role('assistant')
  const assistantActive = assistant.state === 'working'
  const reviewerActive = role('reviewer').state === 'working'
  const builders = repos.map((r) => r.builder).filter(Boolean)
  const builderRunning = builders.some((b) => b.running)
  const builderLast = builders.map((b) => b.lastRunAt).filter(Boolean).sort().at(-1) ?? null
  const pa = paState(repos, now)

  const card = assistantActive ? currentCard(repos, snapshot?.board) : null

  const subagentsWorking = SUBAGENT_ROLES.filter((r) => role(r.id).state === 'working').length
  const working = [assistantActive, builderRunning].filter(Boolean).length + subagentsWorking
  const idleFor = (iso) => (iso ? `idle ${since(iso, now)}` : 'idle')
  const waitingSince = waitingFor.map((l) => l.at).sort().at(-1) ?? null

  let statusText = 'idle'
  if (working) {
    statusText = card
      ? priv(`working on ${ref(card)}`, 'working on 1 task', hidden(card.repo))
      : `${working} agent${working === 1 ? '' : 's'} working`
  }

  // --- activity ------------------------------------------------------------
  const activity = repos
    .flatMap((r) => r.activity)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((e) => ({ key: `activity ${e.repo} event ${e.id}`, line: { at: e.at, role: e.role, who: e.who, text: priv(e.text, namesPrivate(e.publicText) ? e.publicPlain : e.publicText) } }))
    .filter(({ key, line }) => shown(key, line))
    .slice(0, 10)
    .map(({ line }) => line)

  // --- the map -------------------------------------------------------------
  const agentFor = (r) => {
    const last = r.activity.find((e) => e.role === 'assistant' || e.role === 'pa' || e.role === 'builder')
    if (last?.role === 'assistant') return 'assistant'
    if (r.builder && !last) return 'builder'
    return last?.role ?? (r.repo.private ? 'assistant' : 'pa')
  }
  // The whole title is checked: a cut one may hold half a private name.
  const taskText = (t, repo) => {
    if (owner) return cut(t.title ?? '', 24)
    if (hidden(repo)) return 'private task'
    if (!t.fromTeam) return FROM_OTHERS[t.kind]
    return namesPrivate(t.title) ? 'private task' : cut(t.title ?? '', 24)
  }
  const repoNode = (r) => ({
    name: priv(r.repo.name, 'private repo', hidden(r.repo)),
    agent: agentFor(r),
    tasks: r.openTasks.slice(0, 2).map((t) => ({
      text: taskText(t, r.repo),
      status: t.draft ? 'draft' : t.kind === 'pr' ? 'in review' : 'open',
      state: t.by?.toLowerCase() === 'vanoorschot-assistant' && assistantActive ? 'working' : 'idle'
    }))
  })

  const subagentTiles = (side) =>
    SUBAGENT_ROLES.filter((r) => r.side === side).map((r) => {
      const s = role(r.id)
      return { id: r.id, name: r.name, note: 'subagent', side, state: s.state, since: s.since, status: roleStatus(s, r.busy, now) }
    })
  const map = {
    pillar: { roles: AGENT_ROLE_COUNT, sessions: usage?.sessions24h ?? 0, working },
    agents: [
      { id: 'pa', name: 'PA', note: 'Claude app', side: 'left', ...pa, status: pa.state === 'working' ? 'working' : idleFor(pa.since), star: true },
      ...subagentTiles('left'),
      { id: 'me', name: 'Sebastiaan', side: 'left', state: 'waiting', since: waitingSince, status: `${waitingFor.length} waiting` },
      { id: 'assistant', name: 'Assistant', note: 'agent VM', side: 'right', ...secretaryTile(assistant, { lastRunResult: agents.lastRunResult, queue }, now), star: true },
      { id: 'builder', name: 'Builder', note: 'CI runner', side: 'right', state: builderRunning ? 'working' : 'idle', since: builderLast, status: builderRunning ? 'testing' : idleFor(builderLast) },
      ...subagentTiles('right')
    ],
    flow: FLOW,
    groups: [
      { side: 'left', label: 'PUBLIC REPOS', repos: repos.filter((r) => !r.repo.private).map(repoNode) },
      { side: 'right', label: 'PRIVATE REPOS', repos: repos.filter((r) => r.repo.private).map(repoNode) }
    ],
    links: reviewerActive ? [{ from: 'reviewer', to: 'assistant', kind: 'review' }] : []
  }

  // --- one finished task ------------------------------------------------------
  // Someone else's title and words stay out of the public feed, also in a
  // pull request Sebastiaan merged.
  const story = (t) => ({
    title: priv(`${t.repo.name}#${t.number} · ${owner || t.fromTeam ? cut(t.title, 40) : FROM_OTHERS.pr}`, 'task in a private repo · content hidden', hidden(t.repo)),
    url: owner || !hidden(t.repo) ? t.url : null,
    messages: t.messages.map((m) => ({
      at: m.at,
      role: m.role,
      who: { me: 'Sebastiaan', pa: 'PA', assistant: 'assistant', reviewer: 'reviewer', builder: 'builder' }[m.role],
      text: priv(m.text, m.generic, hidden(t.repo) || !m.fromTeam)
    }))
  })
  const t = snapshot?.thread
  let thread = NO_STORY
  if (t) {
    const told = story(t)
    // A public repo's story is checked whole and uncut, as the collector does.
    const checked = hidden(t.repo) ? told : t
    if (shown(`story ${t.repo.fullName}#${t.number}`, checked)) thread = told
  }

  // --- server ---------------------------------------------------------------------
  const checks = health ?? []
  const uptimes = checks.map((c) => c.uptime).filter((u) => typeof u === 'number')
  const publicNames = publicCheckNames(checks.map((c) => c.name))
  const healthTiles = checks.map((c, i) => ({
    name: owner ? c.name : publicNames[i],
    ok: isOk(c.status),
    text: owner ? `${c.status} · last ping ${since(c.lastPing, now) || 'never'}${c.lastPing ? ' ago' : ''}` : isOk(c.status) ? 'running' : 'needs attention'
  }))

  const waiting = owner ? waitingLines.slice(0, WAITING_SHOWN).map(nextStepItem) : []
  const waitingNotShown = owner ? Math.max(0, waitingLines.length - WAITING_SHOWN) : 0
  // What the Secretary is still fixing before a pull request can be merged.
  const fixing = owner ? fixingLines.map((f) => ({ text: `fixing PR ${ref(f.item)}: ${f.reason}`, at: f.item.createdAt, url: f.item.url })) : []
  // What would be his step but has to wait, shown under the Secretary.
  const held = owner ? heldLines.map(heldItem) : []

  // --- agent events and plan limits --------------------------------------------
  const recent = agents.recent.map((e) => ({ at: e.at, ...describeAgentEvent(e, e.repo ? (repoLabel(e.repo) ?? 'a private repo') : null) }))
  // A window past its reset time no longer says anything about the usage.
  const unexpired = (w) => (w && Date.parse(w.resetsAt) > now ? w : null)
  const limits = { fiveHour: unexpired(agents.limits?.fiveHour), sevenDay: unexpired(agents.limits?.sevenDay), asOf: agents.limits?.asOf ?? null }

  const latest = activity[0] ? { text: activity[0].text, at: activity[0].at } : { text: 'no activity yet', at: new Date(now).toISOString() }

  return {
    version: 1,
    viewer: owner ? 'owner' : 'public',
    generatedAt: new Date(now).toISOString(),
    status: { state: working ? 'working' : 'idle', text: statusText },
    latest,
    stats: {
      tasksDone7d: repos.reduce((n, r) => n + r.mergedPrs7d + r.closedIssues7d, 0),
      prsMerged7d: repos.reduce((n, r) => n + r.mergedPrs7d, 0),
      waiting: waitingFor.length,
      roles: AGENT_ROLE_COUNT,
      uptime30d: uptimes.length ? Math.min(...uptimes) : null
    },
    waiting,
    waitingNotShown,
    fixing,
    held,
    map,
    activity,
    recent,
    // Usage numbers are not for public view: the public feed has no `usage`
    // field at all rather than an empty one.
    ...(owner ? { usage: usageBlock(usage, limits) } : {}),
    // Owner only as well: the public feed has no `vmUpdate` field at all.
    ...(owner ? { vmUpdate: vmUpdateBlock(vmUpdate, timeZone) } : {}),
    thread,
    health: healthTiles
  }
}

// The owner feed's `usage`: tokens per day of the last 14 days, the 14-day
// session and token totals, and the plan limits.
function usageBlock(usage, limits) {
  const days = (usage?.days ?? []).slice(-14)
  return {
    days: days.map(({ date, tokens }) => ({ date, tokens })),
    sessions: days.reduce((n, d) => n + d.sessions, 0),
    tokens: days.reduce((n, d) => n + d.tokens, 0),
    tokensScope: 'sessions on the agent VM only',
    // Usage by repo is left out until the exporter can tell repos apart:
    // it put everything under one repo.
    splitLabel: 'by repo: not known yet',
    split: [],
    limits
  }
}

// The VM 100 update state in plain words: why a failed, put back or
// cancelled update ended, a short fixed text per code.
const VM_UPDATE_REASONS = {
  check_failed: 'the checks failed',
  check_not_started: 'the checks did not start',
  answer_refused: 'the approval was refused',
  expired: 'the request expired',
  master_changed: 'master changed in the meantime',
  unreachable: 'something could not be reached',
  other: 'another reason'
}
// A test or a dry run must never look like an install: it has a `marker`,
// and its text starts with it in capitals (idle aside: nothing runs then).
const VM_UPDATE_MODES = { test: { marker: 'test', noun: 'test run (not an install)' }, 'dry-run': { marker: 'dry run', noun: 'dry run (not an install)' } }

// Each state's look and text. `request` is the request's short commit,
// `installed` the installed one's, `noun` what waits, `reason` the reason
// in words, `at` the clock time of `checkedAt`.
const VM_UPDATE_ROWS = {
  unknown: () => ['grey', 'VM 100 update: state unknown'],
  idle: () => ['quiet', 'VM 100 update: nothing waiting'],
  // No card title: one request can hold the commits of several cards.
  waiting: ({ request, noun }) => ['amber', `A VM 100 ${noun} waits for your passkey: check the code and the commit list in the message before you approve${request ? ` · request ${request}` : ''}`],
  installing: () => ['neutral', 'VM 100 update: installing'],
  // `at` is when the updater last checked the state, not when it installed.
  installed: ({ installed, at }) => ['quiet', `VM 100 update: installed${installed ? ` ${installed}` : ''} (checked ${at})`],
  failed: ({ reason }) => ['red', `VM 100 update failed: ${reason}`],
  put_back: ({ reason }) => ['red', `VM 100 update put back: ${reason}`],
  cancelled: ({ reason, at }) => ['quiet', `VM 100 update cancelled: ${reason} (checked ${at})`]
}

// The owner feed's `vmUpdate`, from the store's view: an unknown state says
// nothing but that, and never "installed". Only states and short commits:
// no code, link or title.
function vmUpdateBlock(u, timeZone) {
  const short = (sha) => (sha ? sha.slice(0, 7) : null)
  const mode = u.state === 'idle' ? null : (VM_UPDATE_MODES[u.mode] ?? null)
  const [look, text] = VM_UPDATE_ROWS[u.state]({
    request: short(u.requestCommit),
    installed: short(u.installedCommit),
    noun: mode?.noun ?? 'update',
    reason: VM_UPDATE_REASONS[u.reason] ?? 'no reason given',
    at: u.checkedAt ? clock(u.checkedAt, timeZone) : ''
  })
  return {
    state: u.state,
    mode: u.mode,
    requestShort: short(u.requestCommit),
    installedShort: short(u.installedCommit),
    reason: u.reason,
    checkedAt: u.checkedAt,
    look,
    marker: mode?.marker ?? null,
    text: mode ? `${mode.marker.toUpperCase()} · ${text}` : text
  }
}

// Every repo the desk knows from its settings: the watched ones, and those
// named in GATE_REPOS and DEFAULT_BRANCHES.
export const knownRepos = (config) => [...config.repos, ...config.gateRepos, ...Object.keys(config.defaultBranches)]

// The full names (lower case) of the repos the public feed may not name: the
// loaded private ones, and every known repo (`snapshot.known`) that isn't
// loaded and public, such as one that hasn't loaded yet or isn't watched:
// its privacy is unknown, so it counts as private, the safe side.
function privateNames(snapshot) {
  const repos = snapshot?.repos ?? []
  const loadedPublic = new Set(repos.filter((r) => !r.repo.private).map((r) => r.repo.fullName.toLowerCase()))
  const all = [...repos.map((r) => r.repo.fullName), ...(snapshot?.known ?? [])].map((n) => n.toLowerCase())
  return [...new Set(all)].filter((n) => !loadedPublic.has(n))
}

// Does this text name one of the snapshot's private repos?
export function namesPrivateRepo(text, snapshot) {
  const lower = String(text ?? '').toLowerCase()
  for (const fullName of privateNames(snapshot)) {
    const name = fullName.split('/').pop().toLowerCase()
    // Match the name as a whole word-ish token, e.g. "link-pilot" or "assistant#12".
    const names = [fullName.toLowerCase(), `${name}#`, `${name}/`]
    if (name.length > 3 && !['assistant'].includes(name)) names.push(name)
    if (names.some((n) => lower.includes(n))) return true
  }
  return false
}

// Last line of defence: the public feed may not mention a private repo.
export function assertNoPrivateNames(feed, snapshot) {
  if (namesPrivateRepo(JSON.stringify(feed), snapshot)) throw new Error('public feed would show a private repo')
}

// The public feed while there is no safe one yet: no repo data at all, only
// that the desk is starting. The collector serves it when the first public
// feed after a start fails the leak check, so the page (and the owner view
// next to it) stays up.
export function startingFeed(now = Date.now()) {
  const feed = buildFeed('public', { snapshot: null, usage: null, health: null, now })
  const at = new Date(now).toISOString()
  return { ...feed, status: { state: 'idle', text: STARTING }, latest: { text: STARTING, at } }
}
