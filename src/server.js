// The agent-desk service. Routes (all under /api/agent-desk/):
//   GET  feed.json      the public feed, or the full feed for Sebastiaan via Access
//   GET  stream         the same feed, live (Server-Sent Events)
//   POST ingest         usage numbers from the exporter, via its Access service token
//   POST ingest/events  agent events (hooks, doorbell, limits), same service token
//   POST ingest/vm-update  the VM 100 updater's state, via its own service token
//   POST github         GitHub webhook deliveries, signed with GITHUB_WEBHOOK_SECRET
//   GET  healthz        is the service up and has it collected anything
// Everything else: 404.

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { loadConfig } from './config.js'
import { createAccessVerifier, isExporter, isOwner, isVmUpdater } from './access.js'
import { createGitHub } from './github.js'
import { createUsageStore, parseUsageReport } from './usage.js'
import { createEventStore, parseAgentEvent } from './events.js'
import { createCollector } from './collector.js'
import { createFeedStream } from './stream.js'
import { createUpdaterDoneStore } from './updaterdone.js'
import { createVmUpdateStore, parseVmUpdate } from './vmupdate.js'
import { isSignedBy, movesSteps, repoToRefresh } from './webhook.js'

const PREFIX = '/api/agent-desk/'
// GitHub caps deliveries at 25 MB; the five events we use are far smaller.
const WEBHOOK_BODY_LIMIT = 1024 * 1024

function send(res, status, body, extra = {}) {
  const json = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra
  })
  res.end(json)
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const readBody = async (req, limit = 16 * 1024) => (await readRawBody(req, limit)).toString('utf8')

export function createHandler({ config, collector, usage, events, vmUpdate, stream, verifyAccessJwt }) {
  // The verified Access claims of a request, or null.
  const claimsOf = async (req) => {
    const jwt = req.headers['cf-access-jwt-assertion']
    return jwt ? await verifyAccessJwt(jwt) : null
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://local')
    if (!url.pathname.startsWith(PREFIX)) return send(res, 404, { error: 'not found' })
    const route = url.pathname.slice(PREFIX.length)

    try {
      if (route === 'feed.json' && req.method === 'GET') {
        const feeds = collector.state.feeds
        if (!feeds) return send(res, 503, { error: 'not collected yet' })
        const claims = await claimsOf(req)
        // `Vary` so no cache in between hands one person's feed to another.
        return send(res, 200, isOwner(claims, config.access.ownerEmail) ? feeds.owner : feeds.public, {
          Vary: 'Cf-Access-Jwt-Assertion'
        })
      }

      if (route === 'stream' && req.method === 'GET') {
        const claims = await claimsOf(req)
        const owner = isOwner(claims, config.access.ownerEmail)
        return stream.open(req, res, { owner, expiresAt: owner ? claims.exp * 1000 : null, feeds: collector.state.feeds })
      }

      if (route === 'ingest' && req.method === 'POST') {
        const claims = await claimsOf(req)
        if (!isExporter(claims, config.access.serviceClientId)) return send(res, 403, { error: 'forbidden' })
        let report
        try {
          report = parseUsageReport(await readBody(req))
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
        await usage.save(report)
        collector.rebuild()
        return send(res, 202, { ok: true })
      }

      if (route === 'ingest/events' && req.method === 'POST') {
        const claims = await claimsOf(req)
        if (!isExporter(claims, config.access.serviceClientId)) return send(res, 403, { error: 'forbidden' })
        let event
        try {
          event = parseAgentEvent(await readBody(req))
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
        events.apply(event)
        collector.rebuild()
        return send(res, 202, { ok: true })
      }

      // Only the updater's own token: the exporter's is shared with the
      // hooks and the doorbell, and an empty setting lets nobody in.
      if (route === 'ingest/vm-update' && req.method === 'POST') {
        const claims = await claimsOf(req)
        if (!isVmUpdater(claims, config.access.vmUpdateClientId)) return send(res, 403, { error: 'forbidden' })
        let update
        try {
          update = parseVmUpdate(await readBody(req))
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
        vmUpdate.save(update)
        // Answer at once: comparing commits on GitHub can take a while.
        collector.vmUpdateArrived().catch((e) => console.error(`agent-desk: vm update: ${e.message}`))
        return send(res, 202, { ok: true })
      }

      if (route === 'github' && req.method === 'POST') {
        if (!config.githubWebhookSecret) return send(res, 503, { error: 'webhook not configured' })
        let body
        try {
          body = await readRawBody(req, WEBHOOK_BODY_LIMIT)
        } catch (e) {
          return send(res, 413, { error: e.message })
        }
        if (!isSignedBy(config.githubWebhookSecret, body, req.headers['x-hub-signature-256'])) return send(res, 401, { error: 'bad signature' })
        const eventName = req.headers['x-github-event']
        const text = body.toString('utf8')
        const repo = repoToRefresh(eventName, text)
        // Answer at once: GitHub waits at most 10 s for an answer.
        if (repo) collector.refreshRepo(repo, Date.now(), { withSteps: movesSteps(eventName, text) }).catch((e) => console.error(`agent-desk: refresh ${repo}: ${e.message}`))
        return send(res, 202, { ok: true })
      }

      if (route === 'healthz' && req.method === 'GET') {
        const s = collector.state
        return send(res, s.feeds ? 200 : 503, { ok: Boolean(s.feeds), lastRunAt: s.lastRunAt, error: s.lastError })
      }

      return send(res, 404, { error: 'not found' })
    } catch (e) {
      console.error(`agent-desk: ${req.method} ${url.pathname}: ${e.message}`)
      return send(res, 500, { error: 'internal error' })
    }
  }
}

// A working role turns stale without any event, a stale role's minutes go
// up, and the PA's tile turns idle 20 minutes after its last active time, so
// rebuild (and push) the feed at that moment instead of waiting for the next
// poll. The VM 100 update state turns unknown by itself too, but only the
// owner feed shows it, so that moment rebuilds only the owner feed, on a
// timer of its own. `schedule` replaces both timers with ones for the next
// such moments.
// setTimeout runs a longer delay than MAX_DELAY_MS after 1 ms instead (a
// PA time weeks ahead would rebuild without pause), so a moment further off
// gets a rebuild at MAX_DELAY_MS, which schedules again.
// Docs: https://nodejs.org/api/timers.html#settimeoutcallback-delay-args
const MAX_DELAY_MS = 2 ** 31 - 1
export function createUpdateTimer(collector) {
  const timers = { all: null, owner: null }
  const arm = (key, updateAt, rebuild) => {
    clearTimeout(timers[key])
    if (updateAt === null) return
    const delay = Math.min(MAX_DELAY_MS, Math.max(0, updateAt - Date.now()) + 1000)
    timers[key] = setTimeout(rebuild, delay)
  }
  return {
    schedule() {
      arm('all', collector.nextUpdateAt(), () => collector.rebuild())
      arm('owner', collector.nextOwnerUpdateAt(), () => collector.rebuildOwner())
    },
    stop: () => {
      clearTimeout(timers.all)
      clearTimeout(timers.owner)
    }
  }
}

export async function start(config = loadConfig()) {
  const usage = createUsageStore(config.dataDir)
  await usage.load()
  const events = createEventStore()
  const vmUpdate = createVmUpdateStore()
  const updaterDone = createUpdaterDoneStore(config.dataDir)
  await updaterDone.load()
  const stream = createFeedStream()
  const gh = createGitHub(config)

  const onFeeds = (feeds, options) => {
    stream.broadcast(feeds, options)
    updates.schedule()
  }
  const collector = createCollector({ config, gh, usage, events, vmUpdate, updaterDone, onFeeds })
  const updates = createUpdateTimer(collector)
  const verifyAccessJwt = createAccessVerifier(config.access)

  await collector.run()
  const timer = setInterval(() => void collector.run(), config.pollSeconds * 1000)

  const server = createServer(createHandler({ config, collector, usage, events, vmUpdate, stream, verifyAccessJwt }))
  server.listen(config.port, () => console.log(`agent-desk: listening on ${config.port}, watching ${config.repos.length} repos`))

  const stop = () => {
    clearInterval(timer)
    updates.stop()
    // Open streams would keep the server from closing.
    stream.closeAll()
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  start().catch((e) => {
    console.error(`agent-desk: could not start: ${e.message}`)
    process.exit(1)
  })
}
