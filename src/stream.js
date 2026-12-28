// The live feed: Server-Sent Events on GET /api/agent-desk/stream. Each
// viewer keeps one connection open and gets the feed again on every change.
// Whether a connection gets the public or the full feed is decided once, when
// it opens, exactly as for feed.json; an owner connection closes when its
// Access token expires, so the browser reconnects and is checked again.
//
// Cloudflare Tunnel passes the stream through unbuffered only because of the
// `text/event-stream` content type, and drops a connection that is quiet for
// about 100 s, hence a `: ping` comment every 25 s. The browser's EventSource
// reconnects by itself.
// Docs: https://html.spec.whatwg.org/multipage/server-sent-events.html

export const PING_MS = 25 * 1000

const message = (feed) => `event: feed\ndata: ${JSON.stringify(feed)}\n\n`

export function createFeedStream({ pingMs = PING_MS, now = () => Date.now() } = {}) {
  const clients = new Set() // { res, owner, expiresAt }
  let pinger = null

  function drop(client) {
    clients.delete(client)
    client.res.end()
    if (!clients.size && pinger) {
      clearInterval(pinger)
      pinger = null
    }
  }

  // Writes to every open connection that `textFor` gives a text (null: none);
  // owner connections past their token's expiry are closed instead.
  function writeAll(textFor) {
    for (const client of clients) {
      if (client.expiresAt !== null && now() >= client.expiresAt) drop(client)
      else {
        const text = textFor(client)
        if (text) client.res.write(text)
      }
    }
  }

  // `expiresAt` (ms) is when the owner's Access token runs out; null for
  // the public feed.
  function open(req, res, { owner, expiresAt = null, feeds }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Cf-Access-Jwt-Assertion'
    })
    // Node holds the headers back until the first write; send them now so the
    // browser knows the stream is open even before there is a feed.
    res.flushHeaders()
    const client = { res, owner, expiresAt }
    clients.add(client)
    req.on('close', () => drop(client))
    if (!pinger) pinger = setInterval(() => writeAll(() => ': ping\n\n'), pingMs)
    // Before the first collection there is nothing to send yet; the feed
    // follows as soon as it exists.
    if (feeds) res.write(message(owner ? feeds.owner : feeds.public))
  }

  // With `ownerOnly` only the owner connections get the feed: a change that
  // only the owner feed shows sends the public ones nothing at all.
  function broadcast(feeds, { ownerOnly = false } = {}) {
    const texts = { owner: message(feeds.owner), public: ownerOnly ? null : message(feeds.public) }
    writeAll((client) => (client.owner ? texts.owner : texts.public))
  }

  function closeAll() {
    for (const client of clients) drop(client)
  }

  return { open, broadcast, closeAll, size: () => clients.size }
}
