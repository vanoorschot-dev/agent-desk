// Cloudflare Access sends a signed token (a JWT) with every request it lets
// through, in the Cf-Access-Jwt-Assertion header. We check its signature
// against Cloudflare's public keys for the team, so a faked header doesn't
// work: only a request that really passed Access gets the full feed.
//
// Docs: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

import { createPublicKey, verify } from 'node:crypto'

const KEYS_TTL_MS = 60 * 60 * 1000

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

export function createAccessVerifier({ teamDomain, aud }, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let keys = null
  let fetchedAt = 0

  async function getKeys(force = false) {
    if (!force && keys && now() - fetchedAt < KEYS_TTL_MS) return keys
    const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`)
    if (!res.ok) throw new Error(`Access certs answered ${res.status}`)
    const body = await res.json()
    keys = new Map(body.keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]))
    fetchedAt = now()
    return keys
  }

  // Returns the token's claims when it is valid for this application, else null.
  return async function verifyAccessJwt(token) {
    if (!teamDomain || !aud || typeof token !== 'string') return null
    const parts = token.split('.')
    if (parts.length !== 3) return null

    let header, claims
    try {
      header = b64urlJson(parts[0])
      claims = b64urlJson(parts[1])
    } catch {
      return null
    }
    if (header.alg !== 'RS256') return null

    let key = (await getKeys()).get(header.kid)
    if (!key) key = (await getKeys(true)).get(header.kid) // keys rotate
    if (!key) return null

    const signed = Buffer.from(`${parts[0]}.${parts[1]}`)
    const signature = Buffer.from(parts[2], 'base64url')
    if (!verify('RSA-SHA256', signed, key, signature)) return null

    const seconds = now() / 1000
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audiences.includes(aud)) return null
    if (claims.iss !== `https://${teamDomain}`) return null
    if (typeof claims.exp !== 'number' || claims.exp < seconds) return null
    if (typeof claims.nbf === 'number' && claims.nbf > seconds + 60) return null
    return claims
  }
}

// Sebastiaan, signed in through Access.
export function isOwner(claims, ownerEmail) {
  return Boolean(claims && ownerEmail && String(claims.email ?? '').toLowerCase() === ownerEmail)
}

// A request with the Access service token whose Client ID is `clientId`. A
// service token's JWT has no email; its common_name is the token's Client ID.
// An empty `clientId` (not set) matches nobody.
const isServiceToken = (claims, clientId) => Boolean(claims && clientId && !claims.email && claims.common_name === clientId)

// The exporter on the agent VM, using its Access service token.
export const isExporter = (claims, serviceClientId) => isServiceToken(claims, serviceClientId)

// The VM 100 updater, using its own Access service token.
export const isVmUpdater = (claims, vmUpdateClientId) => isServiceToken(claims, vmUpdateClientId)
