// Usage numbers sent by the exporter on the agent VM (step 3), after it has
// summed up Claude Code's session logs. Only totals arrive here: no prompts,
// no file names, no text. Format: docs/ingest.md.

import { readJson, writeJson } from './datafile.js'

const DATE = /^\d{4}-\d{2}-\d{2}$/
// Also used for the repo of an agent event (src/events.js).
export const REPO = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100})?$/
const MAX_BODY_BYTES = 16 * 1024

const isCount = (n) => Number.isInteger(n) && n >= 0 && n < 1e12
export const isTime = (s) => typeof s === 'string' && s.length <= 40 && !Number.isNaN(Date.parse(s))

function checkAgent(a) {
  return a && typeof a.active === 'boolean' && (a.lastActivityAt === null || isTime(a.lastActivityAt))
}

// Returns a clean copy of the report, or throws with the reason.
export function parseUsageReport(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('body too large')
  let r
  try {
    r = JSON.parse(body)
  } catch {
    throw new Error('not JSON')
  }
  if (r?.version !== 1) throw new Error('unknown version')
  if (!isTime(r.sentAt)) throw new Error('bad sentAt')
  if (!Array.isArray(r.days) || r.days.length > 31) throw new Error('bad days')
  for (const d of r.days) {
    if (!DATE.test(d?.date) || !isCount(d.tokens) || !isCount(d.sessions)) throw new Error('bad day')
  }
  if (!Array.isArray(r.repos) || r.repos.length > 50) throw new Error('bad repos')
  for (const x of r.repos) {
    if (!REPO.test(x?.repo ?? '') || !isCount(x.tokens)) throw new Error('bad repo')
  }
  if (!isCount(r.sessions24h)) throw new Error('bad sessions24h')
  if (!checkAgent(r.assistant) || !checkAgent(r.reviewer)) throw new Error('bad agent state')

  return {
    version: 1,
    sentAt: r.sentAt,
    receivedAt: new Date().toISOString(),
    days: r.days.map(({ date, tokens, sessions }) => ({ date, tokens, sessions })),
    repos: r.repos.map(({ repo, tokens }) => ({ repo, tokens })),
    sessions24h: r.sessions24h,
    assistant: { active: r.assistant.active, lastActivityAt: r.assistant.lastActivityAt },
    reviewer: { active: r.reviewer.active, lastActivityAt: r.reviewer.lastActivityAt }
  }
}

export function createUsageStore(dataDir) {
  let latest = null

  return {
    get: () => latest,
    async load() {
      try {
        latest = await readJson(dataDir, 'usage.json')
      } catch {
        latest = null // first start, or nothing sent yet
      }
    },
    async save(report) {
      latest = report
      await writeJson(dataDir, 'usage.json', report)
    }
  }
}
