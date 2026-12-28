// Every few minutes: read GitHub and Healthchecks, then rebuild both feeds.
// A failing source keeps its last good data, so one hiccup doesn't empty
// the page. A GitHub webhook refreshes one repo in between (and, for a pull
// request, the repos whose current step is in it), and every
// rebuild hands the feeds to `onFeeds` (the live stream).

import { readBoard } from './board.js'
import { UPDATER_REPO, commitContains, readRepo, readThread, stepRepoOf } from './github.js'
import { readHealth } from './healthchecks.js'
import { assertNoPrivateNames, buildFeed, knownRepos, namesPrivateRepo, startingFeed } from './feed.js'
import { paLastActive, paNextChangeAt } from './pa.js'
import { createVmUpdateStore } from './vmupdate.js'

// How many of the newest merged pull requests are tried as the story.
const STORY_TRIES = 5

export function createCollector({ config, gh, usage, events, vmUpdate = createVmUpdateStore(), onFeeds = () => {}, fetchImpl = globalThis.fetch, log = console }) {
  const state = { snapshot: null, health: null, feeds: null, lastError: null, lastRunAt: null, board: null }
  const repoCache = new Map() // fullName -> last good readRepo result
  const threadCache = new Map() // "repo#number@merged_at" -> { thread, logged: its skip was logged }
  // Per merge commit of an install that may go through the updater: whether
  // the updater's installed commit contains it. Only for that one installed
  // commit; a new one starts over.
  let contained = { installedCommit: null, merges: new Map() }
  let boardFailing = false
  let leftOutLogged = new Set() // the public items left out at the last rebuild

  // Logs each public item that is left out once, not at every rebuild; one
  // that comes back after it was gone is logged again.
  function logLeftOut(keys) {
    for (const key of keys) if (!leftOutLogged.has(key)) log.warn(`agent-desk: public feed: ${key} names a private repo; left out`)
    leftOutLogged = keys
  }

  // The Backlog cards to drag to Ready and the cards In progress (readBoard),
  // or null. When the board can't be read neither is known, rather than old
  // ones that may have moved by now; that is logged once until a read works
  // again.
  async function readBoardCards() {
    if (!config.board) return null
    try {
      const board = await readBoard(gh, config.board)
      boardFailing = false
      return board
    } catch (e) {
      if (!boardFailing) log.warn(`agent-desk: board: ${e.message}; no cards to drag, and no cards known to be In progress, until it can be read`)
      boardFailing = true
      return null
    }
  }

  async function readRepos(names, now) {
    const results = await Promise.allSettled(names.map((r) => readRepo(gh, r, config, now)))
    results.forEach((res, i) => {
      const name = names[i]
      if (res.status === 'fulfilled') repoCache.set(name, res.value)
      else log.warn(`agent-desk: ${name}: ${res.reason?.message ?? res.reason}`)
    })
  }

  async function snapshotFromCache() {
    const repos = config.repos.map((r) => repoCache.get(r)).filter(Boolean)
    // Every repo the settings name. One that isn't loaded as public (it
    // never loaded, or isn't watched) has an unknown privacy, so the leak
    // check counts it as private.
    const known = knownRepos(config)

    // The most recently merged pull request becomes the "one task" story,
    // unless a public repo's story names a private repo (its title, or a
    // comment that links an issue there): then the next one. A private
    // repo's story is shown hidden, so it never leaks. Checked against the
    // repos of this round each time: a private repo that failed to load
    // before may have loaded now.
    const names = (t) => !t.repo.private && namesPrivateRepo(JSON.stringify(t), { repos, known })
    const previous = state.snapshot?.thread && !names(state.snapshot.thread) ? state.snapshot.thread : null
    const candidates = repos
      .flatMap((r) => r.recentMerged.map((pr) => ({ r, pr, key: `${r.repo.fullName}#${pr.number}@${pr.merged_at}` })))
      .sort((a, b) => Date.parse(b.pr.merged_at) - Date.parse(a.pr.merged_at))
      .slice(0, STORY_TRIES)
    for (const key of threadCache.keys()) if (!candidates.some((c) => c.key === key)) threadCache.delete(key)

    let thread = candidates.length ? null : previous
    for (const { r, pr, key } of candidates) {
      if (!threadCache.has(key)) {
        try {
          threadCache.set(key, { thread: await readThread(gh, r.repo, pr, config, r.paShas), logged: false })
        } catch (e) {
          // Keep the story we had rather than skip to an older one.
          log.warn(`agent-desk: thread: ${e.message}`)
          thread = previous
          break
        }
      }
      const cached = threadCache.get(key)
      if (names(cached.thread)) {
        if (!cached.logged) log.warn(`agent-desk: story ${key} names a private repo; taking the next one`)
        cached.logged = true
        continue
      }
      thread = cached.thread
      break
    }
    return { repos, known, thread, board: state.board }
  }

  // Asks GitHub, once per merge commit, whether the updater's installed
  // commit contains the merge commit of each install that may go through the
  // updater (readRepo's `updater`). Only while the update state is believed:
  // an unknown state never counts as installed. A failed read is left
  // unknown and tried again at the next call.
  async function checkUpdaterInstalls(now) {
    const { state: updateState, installedCommit } = vmUpdate.view(now)
    if (updateState === 'unknown' || !installedCommit) return
    if (contained.installedCommit !== installedCommit) contained = { installedCommit, merges: new Map() }
    const { merges } = contained
    const toCheck = new Set((state.snapshot?.repos ?? []).flatMap((r) => (r.installs ?? []).map((i) => i.updater?.mergeCommit)).filter((m) => m && !merges.has(m)))
    await Promise.all(
      [...toCheck].map(async (merge) => {
        try {
          merges.set(merge, await commitContains(gh, UPDATER_REPO, merge, installedCommit))
        } catch (e) {
          log.warn(`agent-desk: vm update: could not compare ${merge.slice(0, 7)} with the installed commit: ${e.message}`)
        }
      })
    )
  }

  // Per merge commit, whether the believed installed commit contains it, as
  // far as GitHub said; empty while the state is unknown.
  const comparedMerges = (view) => (view.state !== 'unknown' && contained.installedCommit === view.installedCommit ? new Map(contained.merges) : new Map())

  async function run(now = Date.now()) {
    try {
      const [, board] = await Promise.all([readRepos(config.repos, now), readBoardCards()])
      state.board = board
      state.snapshot = await snapshotFromCache()
      await checkUpdaterInstalls(now)
    } catch (e) {
      state.lastError = e.message
      log.warn(`agent-desk: repos: ${e.message}`)
    }
    try {
      state.health = (await readHealth(config, { fetchImpl, now, log })) ?? state.health
    } catch (e) {
      log.warn(`agent-desk: healthchecks: ${e.message}`)
    }
    rebuild(now)
    state.lastRunAt = new Date(now).toISOString()
  }

  // The other watched repos with a hand-off whose current step is a pull
  // request or compare link in `name`. Only repos read before are looked at,
  // so a link never makes the desk read a repo it doesn't watch.
  function reposWithStepIn(name) {
    const key = name.toLowerCase()
    return [...repoCache.entries()]
      .filter(([other, r]) => other !== name && (r.conversations ?? []).some((c) => stepRepoOf(c.steps?.current) === key))
      .map(([other]) => other)
  }

  // Reads one watched repo again, for a GitHub webhook. Returns false for a
  // repo we don't watch. GitHub names are case-insensitive. With `withSteps`
  // (a pull request opened or merged there), also the repos whose current
  // step is a pull request there: that step may be done now.
  async function refreshRepo(fullName, now = Date.now(), { withSteps = false } = {}) {
    const name = config.repos.find((r) => r.toLowerCase() === String(fullName).toLowerCase())
    if (!name) return false
    try {
      await readRepos(withSteps ? [name, ...reposWithStepIn(name)] : [name], now)
      state.snapshot = await snapshotFromCache()
      await checkUpdaterInstalls(now)
    } catch (e) {
      log.warn(`agent-desk: refresh ${name}: ${e.message}`)
    }
    rebuild(now)
    return true
  }

  function feedInput(now) {
    const update = vmUpdate.view(now)
    return { snapshot: state.snapshot, usage: usage.get(), health: state.health, agents: events.view(now), vmUpdate: update, comparedMerges: comparedMerges(update), timeZone: config.timeZone, now }
  }

  // Also called right after new usage numbers or an agent event arrive.
  function rebuild(now = Date.now()) {
    const input = feedInput(now)
    const owner = buildFeed('owner', input)
    const leftOut = new Set()
    const pub = buildFeed('public', { ...input, onLeftOut: (key) => leftOut.add(key) })
    logLeftOut(leftOut)
    try {
      assertNoPrivateNames(pub, state.snapshot)
      state.feeds = { owner, public: pub }
      state.lastError = null
    } catch (e) {
      // Keep serving the last safe public feed, or the starting feed when
      // there is none yet; the owner always gets the new one. Say why in the log.
      state.lastError = e.message
      if (state.feeds) {
        log.error(`agent-desk: ${e.message}; keeping the previous feed`)
        state.feeds.owner = owner
      } else {
        log.error(`agent-desk: ${e.message}; serving the starting public feed`)
        state.feeds = { owner, public: startingFeed(now) }
      }
    }
    onFeeds(state.feeds)
  }

  // Only the owner feed shows the VM 100 update state (and the install rows
  // it ends), so a change in it rebuilds and pushes only the owner feed: the
  // public feed and stream don't move, and so can't tell when the updater
  // reported. Before the first collection there is nothing to push yet.
  function rebuildOwner(now = Date.now()) {
    if (!state.feeds) return
    state.feeds.owner = buildFeed('owner', feedInput(now))
    onFeeds(state.feeds, { ownerOnly: true })
  }

  // Right after the updater sent its state.
  async function vmUpdateArrived(now = Date.now()) {
    await checkUpdaterInstalls(now)
    rebuildOwner(now)
  }

  // When the feeds change by themselves, without an event or a poll: a
  // role's state from the agent events, or the PA's tile. Null when nothing
  // will.
  function nextUpdateAt(now = Date.now()) {
    const times = [events.nextUpdateAt(now), paNextChangeAt(paLastActive(state.snapshot?.repos ?? []), now)].filter((t) => t !== null)
    return times.length ? Math.min(...times) : null
  }

  // When the owner feed alone changes by itself: the update state becomes
  // believed or unknown. Null when it won't.
  const nextOwnerUpdateAt = (now = Date.now()) => vmUpdate.nextChangeAt(now)

  return { state, run, rebuild, rebuildOwner, refreshRepo, vmUpdateArrived, nextUpdateAt, nextOwnerUpdateAt }
}
