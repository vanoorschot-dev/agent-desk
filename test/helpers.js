import { generateKeyPairSync, sign } from 'node:crypto'

export const NOW = Date.parse('2026-12-16T12:00:00Z')
export const ago = (min) => new Date(NOW - min * 60_000).toISOString()

export function testConfig(over = {}) {
  return {
    port: 0,
    dataDir: '/tmp/agent-desk-test',
    pollSeconds: 120,
    repos: ['SebastiaanvanOorschot/HobbyHub', 'vanoorschot-dev/link-pilot'],
    githubTokens: {},
    ownerLogin: 'SebastiaanvanOorschot',
    assistantLogin: 'vanoorschot-assistant',
    paEmails: ['noreply@anthropic.com'],
    waitingLabel: 'needs-sebastiaan',
    installLabel: 'needs-install',
    defaultBranches: { 'vanoorschot-dev/webserver': 'main' },
    // the gate's tests use link-pilot
    gateRepos: ['vanoorschot-dev/link-pilot'],
    paStatusRepo: 'vanoorschot-dev/agent-desk',
    board: null,
    healthchecksKey: '',
    healthchecksUrl: 'https://hc.test',
    access: { teamDomain: 'team.cloudflareaccess.com', aud: 'aud-1', ownerEmail: 'seb@example.com', serviceClientId: 'client-1.access' },
    ...over
  }
}

// A key pair and a signer that make Cloudflare-style Access tokens.
export function accessKeys(kid = 'k1') {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  const makeToken = (claims, { alg = 'RS256', keyId = kid, key = privateKey } = {}) => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const head = enc({ alg, kid: keyId, typ: 'JWT' })
    const body = enc(claims)
    const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')
    return `${head}.${body}.${sig}`
  }
  return { jwk, makeToken, privateKey }
}

export const certsFetch = (jwks) => async () => ({ ok: true, json: async () => ({ keys: jwks }) })

export function goodClaims(over = {}) {
  return { aud: ['aud-1'], iss: 'https://team.cloudflareaccess.com', exp: NOW / 1000 + 3600, nbf: NOW / 1000 - 10, email: 'seb@example.com', ...over }
}

// What readRepo returns, for feed tests.
export function repoResult({ fullName, private: isPrivate, ...over }) {
  const [owner, name] = fullName.split('/')
  return {
    repo: { fullName, owner, name, private: isPrivate },
    activity: [],
    openTasks: [],
    conversations: [],
    installs: [],
    mergedPrs7d: 0,
    closedIssues7d: 0,
    recentMerged: [],
    paLastAt: null,
    paShas: new Set(),
    builder: isPrivate ? { running: false, lastRunAt: ago(120) } : null,
    ...over
  }
}

export function usageReport(over = {}) {
  return {
    version: 1,
    sentAt: ago(1),
    receivedAt: ago(1),
    days: [
      { date: '2026-12-15', tokens: 1000, sessions: 2 },
      { date: '2026-12-16', tokens: 3000, sessions: 1 }
    ],
    repos: [
      { repo: 'link-pilot', tokens: 3000 },
      { repo: 'HobbyHub', tokens: 1000 }
    ],
    sessions24h: 3,
    assistant: { active: true, lastActivityAt: ago(1) },
    reviewer: { active: false, lastActivityAt: ago(30) },
    ...over
  }
}

// A good VM 100 update state as the updater sends it, with `over` on top.
export function vmUpdateBody(over = {}) {
  return { version: 1, state: 'waiting', mode: 'install', requestCommit: 'a'.repeat(40), installedCommit: 'b'.repeat(40), reason: null, checkedAt: ago(1), sentAt: ago(1), ...over }
}

// Every key in a feed, at any depth (in objects and in arrays).
export function keysDeep(value) {
  if (Array.isArray(value)) return value.flatMap(keysDeep)
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysDeep(inner)])
}

// One open issue or pull request as readRepo's `conversations` has it.
export function conversation(over = {}) {
  return {
    kind: 'issue',
    number: 1,
    title: 'Task',
    url: `u${over.number ?? 1}`,
    createdAt: ago(120),
    draft: false,
    labelled: false,
    head: null,
    headSha: null,
    closes: [],
    labelAt: null,
    botCommentUrl: null,
    botFirstLine: null,
    handedOff: false,
    compare: null,
    reviewedSha: null,
    mergeHere: null,
    gate: null,
    ownerAnsweredAt: null,
    // a pull request by the bot or Sebastiaan, in a repo where the review
    // gate runs, unless a test says otherwise
    fromTeam: over.kind === 'pr',
    gated: over.kind === 'pr',
    bySecretary: false,
    ...over
  }
}

// The review gate as readRepo reads it.
export const gate = (state, reason = '') => ({ state, reason })

// The doorbell starting the Secretary, as an agent event.
export const rang = (at) => ({ kind: 'doorbell_rang', session: null, at })

// An agent event as parseAgentEvent returns it.
export function agentEvent(over = {}) {
  return { kind: 'session_start', session: 's1', agentType: null, repo: null, at: ago(1), data: {}, ...over }
}
