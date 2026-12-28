// The installs the VM 100 updater did, as the desk saw them: once all five
// conditions held for an install item (docs/agent-desk-feed.md, "Installs
// through the updater"), it is recorded here and stays done, whatever the
// update state or the comments read say later: the state turns unknown
// after a restart or while VM 100 is down, and the bot's hand-off drops out
// of the comments read after 30 days. Kept in DATA_DIR, so a restart of the
// desk keeps it too.

import { readJson, writeJson } from './datafile.js'

const FILE = 'updater-installs.json'
const COMMIT = /^[0-9a-f]{40}$/

const keyOf = (fullName, number) => `${fullName.toLowerCase()}#${number}`
const isRecord = (r) => Boolean(r) && typeof r.repo === 'string' && Number.isInteger(r.number) && COMMIT.test(r.mergeCommit ?? '') && typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at))

// Without `dataDir` the records live in memory only (for tests).
export function createUpdaterDoneStore(dataDir = null, log = console) {
  const done = new Map() // "owner/name#12" -> { repo, number, mergeCommit, at }
  let saving = Promise.resolve()

  return {
    // A missing file is a first start; an unreadable one, or a record in it
    // that isn't one, counts as nothing recorded.
    async load() {
      if (!dataDir) return
      let saved
      try {
        saved = await readJson(dataDir, FILE)
      } catch (e) {
        if (e.code !== 'ENOENT') log.warn(`agent-desk: ${FILE} unreadable, nothing recorded as installed by the updater: ${e.message}`)
        return
      }
      for (const r of Array.isArray(saved?.items) ? saved.items : []) if (isRecord(r)) done.set(keyOf(r.repo, r.number), r)
    },

    // Records items (`{ repo, number, mergeCommit }`) as done at `now`; a
    // new merge commit for an item replaces its record. Saves once when
    // anything changed; a failed save is logged, and the records stay in
    // memory. Saves go one after the other, each with the records as they
    // are when it starts, so the last one written holds them all.
    async record(items, now = Date.now()) {
      const changed = items.filter((i) => done.get(keyOf(i.repo, i.number))?.mergeCommit !== i.mergeCommit)
      if (!changed.length) return
      for (const { repo, number, mergeCommit } of changed) done.set(keyOf(repo, number), { repo, number, mergeCommit, at: new Date(now).toISOString() })
      if (!dataDir) return
      saving = saving.then(async () => {
        try {
          await writeJson(dataDir, FILE, { version: 1, items: [...done.values()] })
        } catch (e) {
          log.error(`agent-desk: could not save ${FILE}: ${e.message}`)
        }
      })
      await saving
    },

    // Whether an install item of repo `fullName` is done through the
    // updater. Not when the install label was set again after the record
    // (as a hand install's report counts only after the label), when the
    // item now names another merge commit (a new change), or when the bot
    // posted a newer hand-off that doesn't go through the updater (a later
    // install by hand). A hand-off that dropped out of the comments read
    // (`handOffAt` null) leaves the record in force.
    isDone(fullName, item) {
      const r = done.get(keyOf(fullName, item.number))
      if (!r) return false
      if (item.updater && item.updater.mergeCommit !== r.mergeCommit) return false
      if (!item.updater && item.handOffAt && Date.parse(item.handOffAt) > Date.parse(r.at)) return false
      return !(item.labelAt && Date.parse(item.labelAt) > Date.parse(r.at))
    }
  }
}
