// The state of the VM 100 updater, sent by the updater itself with its own
// Access service token (POST ingest/vm-update). The updater installs a few
// of the factory's scripts only after Sebastiaan approves the exact version
// with his passkey; the desk only shows where that stands. Information only:
// nothing on the desk can approve, start or change an update, and no code,
// challenge, key, URL or commit title is ever accepted here. Format:
// docs/ingest.md.
//
// The state lives in memory: it is only believed for 5 minutes after the
// updater last confirmed it, and the updater sends it again well within that.

const STATES = ['idle', 'waiting', 'installing', 'installed', 'failed', 'put_back', 'cancelled']
const MODES = new Set(['install', 'dry-run', 'test'])
const REASONS = new Set(['check_failed', 'check_not_started', 'answer_refused', 'expired', 'master_changed', 'unreachable', 'other'])
// The states that may say why they came about.
const STATES_WITH_REASON = new Set(['failed', 'put_back', 'cancelled'])
const COMMIT = /^[0-9a-f]{40}$/
// UTC with the Z, whole seconds or a fraction of up to 6 digits.
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?Z$/
const MAX_BODY_BYTES = 2 * 1024

// A state is believed by the updater's own time, `checkedAt`: at most this
// old, and at most this far ahead of the desk's clock.
export const MAX_AGE_MS = 5 * 60 * 1000
export const MAX_AHEAD_MS = 60 * 1000

export const UNKNOWN = { state: 'unknown', mode: null, requestCommit: null, installedCommit: null, reason: null, checkedAt: null }

// The time as an ISO string, or null when it isn't UTC with the Z or is a
// date that doesn't exist (Date.parse takes 30 February as 2 March).
function utcTime(value) {
  const m = typeof value === 'string' ? value.match(UTC_TIME) : null
  if (!m) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== m[1] ? null : new Date(ms).toISOString()
}

const isCommitOrNull = (value) => value === null || (typeof value === 'string' && COMMIT.test(value))

// Returns a clean copy of the state, or throws with the reason. Every field
// must be there; anything else in the body is dropped.
export function parseVmUpdate(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('body too large')
  let u
  try {
    u = JSON.parse(body)
  } catch {
    throw new Error('not JSON')
  }
  if (u?.version !== 1) throw new Error('unknown version')
  if (!STATES.includes(u.state)) throw new Error('bad state')
  if (!MODES.has(u.mode) && !(u.mode === null && u.state === 'idle')) throw new Error('bad mode')
  if (!isCommitOrNull(u.requestCommit)) throw new Error('bad requestCommit')
  if (!isCommitOrNull(u.installedCommit)) throw new Error('bad installedCommit')
  if (u.reason !== null && !(REASONS.has(u.reason) && STATES_WITH_REASON.has(u.state))) throw new Error('bad reason')
  const checkedAt = utcTime(u.checkedAt)
  if (!checkedAt) throw new Error('bad checkedAt')
  const sentAt = utcTime(u.sentAt)
  if (!sentAt) throw new Error('bad sentAt')
  return { version: 1, state: u.state, mode: u.mode, requestCommit: u.requestCommit, installedCommit: u.installedCommit, reason: u.reason, checkedAt, sentAt }
}

const isBelieved = (checkedAt, now) => {
  const age = now - Date.parse(checkedAt)
  return age <= MAX_AGE_MS && age >= -MAX_AHEAD_MS
}

export function createVmUpdateStore() {
  let latest = null

  return {
    save(update) {
      latest = update
    },
    // The state at `now`: UNKNOWN when nothing came yet, or when the last one
    // is too old or too far ahead.
    view(now = Date.now()) {
      if (!latest || !isBelieved(latest.checkedAt, now)) return UNKNOWN
      const { state, mode, requestCommit, installedCommit, reason, checkedAt } = latest
      return { state, mode, requestCommit, installedCommit, reason, checkedAt }
    },
    // When the view changes by itself: a time ahead comes within reach, or a
    // believed state gets too old. Null when it won't change by itself.
    nextChangeAt(now = Date.now()) {
      if (!latest) return null
      const at = Date.parse(latest.checkedAt)
      if (at - now > MAX_AHEAD_MS) return at - MAX_AHEAD_MS
      return now - at <= MAX_AGE_MS ? at + MAX_AGE_MS : null
    }
  }
}
