import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccessVerifier, isExporter, isOwner, isVmUpdater } from '../src/access.js'
import { NOW, accessKeys, certsFetch, goodClaims } from './helpers.js'

const cfg = { teamDomain: 'team.cloudflareaccess.com', aud: 'aud-1' }

test('accepts a token signed by Access for this application', async () => {
  const { jwk, makeToken } = accessKeys()
  const verify = createAccessVerifier(cfg, { fetchImpl: certsFetch([jwk]), now: () => NOW })
  const claims = await verify(makeToken(goodClaims()))
  assert.equal(claims.email, 'seb@example.com')
})

test('refuses wrong audience, issuer, expired, not-yet-valid and bad algorithm', async () => {
  const { jwk, makeToken } = accessKeys()
  const verify = createAccessVerifier(cfg, { fetchImpl: certsFetch([jwk]), now: () => NOW })
  assert.equal(await verify(makeToken(goodClaims({ aud: ['other'] }))), null)
  assert.equal(await verify(makeToken(goodClaims({ iss: 'https://evil.example' }))), null)
  assert.equal(await verify(makeToken(goodClaims({ exp: NOW / 1000 - 1 }))), null)
  assert.equal(await verify(makeToken(goodClaims({ nbf: NOW / 1000 + 3600 }))), null)
  assert.equal(await verify(makeToken(goodClaims(), { alg: 'none' })), null)
})

test('refuses a token signed with another key, and garbage', async () => {
  const { jwk } = accessKeys('k1')
  const other = accessKeys('k1') // same kid, different key
  const verify = createAccessVerifier(cfg, { fetchImpl: certsFetch([jwk]), now: () => NOW })
  assert.equal(await verify(other.makeToken(goodClaims())), null)
  assert.equal(await verify('not.a.token'), null)
  assert.equal(await verify('abc'), null)
  assert.equal(await verify(undefined), null)
})

test('fetches keys again when Cloudflare has rotated them', async () => {
  const oldKey = accessKeys('old')
  const newKey = accessKeys('new')
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return { ok: true, json: async () => ({ keys: calls === 1 ? [oldKey.jwk] : [oldKey.jwk, newKey.jwk] }) }
  }
  const verify = createAccessVerifier(cfg, { fetchImpl, now: () => NOW })
  assert.ok(await verify(oldKey.makeToken(goodClaims())))
  assert.ok(await verify(newKey.makeToken(goodClaims())))
  assert.equal(calls, 2)
})

test('does nothing without settings', async () => {
  const verify = createAccessVerifier({ teamDomain: '', aud: '' })
  assert.equal(await verify('a.b.c'), null)
})

test('fails loudly when the certs cannot be fetched', async () => {
  const { makeToken } = accessKeys()
  const verify = createAccessVerifier(cfg, { fetchImpl: async () => ({ ok: false, status: 500 }), now: () => NOW })
  await assert.rejects(verify(makeToken(goodClaims())), /500/)
})

test('owner and exporter checks', () => {
  assert.equal(isOwner({ email: 'Seb@Example.com' }, 'seb@example.com'), true)
  assert.equal(isOwner({ email: 'someone@else.com' }, 'seb@example.com'), false)
  assert.equal(isOwner(null, 'seb@example.com'), false)
  assert.equal(isOwner({ email: 'seb@example.com' }, ''), false)
  assert.equal(isExporter({ common_name: 'client-1.access' }, 'client-1.access'), true)
  assert.equal(isExporter({ common_name: 'client-1.access', email: 'x@y.z' }, 'client-1.access'), false)
  assert.equal(isExporter({ common_name: 'other' }, 'client-1.access'), false)
  assert.equal(isExporter({ common_name: 'client-1.access' }, ''), false)
})

test('the VM 100 updater check: only its own token, and nobody without the setting', () => {
  assert.equal(isVmUpdater({ common_name: 'updater-1.access' }, 'updater-1.access'), true)
  assert.equal(isVmUpdater({ common_name: 'client-1.access' }, 'updater-1.access'), false)
  assert.equal(isVmUpdater({ common_name: 'updater-1.access', email: 'seb@example.com' }, 'updater-1.access'), false)
  assert.equal(isVmUpdater({ common_name: '' }, ''), false)
  assert.equal(isVmUpdater({ common_name: 'updater-1.access' }, ''), false)
  assert.equal(isVmUpdater(null, 'updater-1.access'), false)
})
