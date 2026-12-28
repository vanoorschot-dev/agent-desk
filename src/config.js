// All settings come from environment variables (on VM 102: the root-only file
// /etc/webserver/agent-desk.env, template in webserver/secrets.example/).
// Nothing secret has a default.

function list(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

// Refuses to start with a time zone Node doesn't know, rather than failing
// on every feed later.
function timeZone(value) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value })
  } catch {
    throw new Error(`TIME_ZONE ${value} is not a known time zone`)
  }
  return value
}

// "owner/name:branch,…" as a map from the lower-case repo name to its branch.
function branches(value) {
  return Object.fromEntries(
    list(value).map((pair) => {
      const i = pair.lastIndexOf(':')
      if (i < 1 || i === pair.length - 1) throw new Error(`DEFAULT_BRANCHES ${pair} is not owner/name:branch`)
      return [pair.slice(0, i).toLowerCase(), pair.slice(i + 1)]
    })
  )
}

// "org/number" of the organization's project board, or no board when empty.
function board(value) {
  if (!value) return null
  const [org, number] = value.split('/')
  if (!org || !/^\d+$/.test(number ?? '')) throw new Error(`BOARD ${value} is not org/number`)
  return { org, number: Number(number) }
}

// The VM 100 updater's own service token. Never the exporter's: that token
// is shared by the hooks and the doorbell, and must not set the update state.
function vmUpdateClientId(value, exporterClientId) {
  if (value && value === exporterClientId) throw new Error('VM_UPDATE_SERVICE_CLIENT_ID must be its own service token, not the one in ACCESS_SERVICE_CLIENT_ID')
  return value
}

export function loadConfig(env = process.env) {
  const repos = list(env.REPOS)
  const serviceClientId = env.ACCESS_SERVICE_CLIENT_ID ?? ''
  return {
    port: Number(env.PORT ?? 8080),
    dataDir: env.DATA_DIR ?? '/data',
    // A safety net: the GitHub webhook brings changes the moment they happen.
    pollSeconds: Number(env.POLL_SECONDS ?? 600),
    // Clock times in feed texts ("your comment on HobbyHub#5 (01:07)").
    timeZone: timeZone(env.TIME_ZONE ?? 'Europe/Amsterdam'),

    // Repos to watch, as owner/name. Whether a repo is private comes from
    // GitHub itself, so a repo made public later shows up by name on its own.
    repos,
    // One read-only token per owner (fine-grained tokens belong to one owner).
    // GITHUB_TOKENS=SebastiaanvanOorschot:github_pat_…,vanoorschot-dev:github_pat_…
    githubTokens: Object.fromEntries(
      list(env.GITHUB_TOKENS).map((pair) => {
        const i = pair.indexOf(':')
        return [pair.slice(0, i).toLowerCase(), pair.slice(i + 1)]
      })
    ),

    // Who is who on GitHub.
    ownerLogin: env.OWNER_LOGIN ?? 'SebastiaanvanOorschot',
    assistantLogin: env.ASSISTANT_LOGIN ?? 'vanoorschot-assistant',
    // Commits made by the PA (the Claude app) carry this author email.
    paEmails: list(env.PA_EMAILS ?? 'noreply@anthropic.com'),
    waitingLabel: env.WAITING_LABEL ?? 'needs-sebastiaan',
    // A merged change that Sebastiaan still has to install on a VM.
    installLabel: env.INSTALL_LABEL ?? 'needs-install',
    // The branch each watched repo merges into, where not `master`. A
    // runbook link counts only on that branch: what Sebastiaan reviewed.
    defaultBranches: branches(env.DEFAULT_BRANCHES ?? 'vanoorschot-dev/webserver:main'),
    // The repos where the review-gate workflow runs. Only there does a green
    // `review-gate` status make a Merge row.
    gateRepos: list(env.GATE_REPOS ?? 'vanoorschot-dev/assistant'),
    // The watched repo whose "PA status" issue says when the PA was last
    // active (src/pa.js).
    paStatusRepo: env.PA_STATUS_REPO ?? 'vanoorschot-dev/agent-desk',
    // The board whose Backlog tells him which card to drag to Ready next.
    // Reading it needs the organization permission Projects: Read.
    board: board(env.BOARD ?? 'vanoorschot-dev/1'),
    // Shared secret of the GitHub webhook; without it every delivery is refused.
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET ?? '',

    // Healthchecks.io: a read-only API key is enough.
    healthchecksKey: env.HEALTHCHECKS_API_KEY ?? '',
    healthchecksUrl: env.HEALTHCHECKS_URL ?? 'https://healthchecks.io',

    // Cloudflare Access in front of ops.sebaslive.xyz.
    access: {
      teamDomain: env.ACCESS_TEAM_DOMAIN ?? '', // e.g. sebaslive.cloudflareaccess.com
      aud: env.ACCESS_AUD ?? '', // the Access application's AUD tag
      ownerEmail: (env.ACCESS_OWNER_EMAIL ?? '').toLowerCase(),
      serviceClientId, // the exporter's service token
      // the VM 100 updater's service token; without it nobody can send the update state
      vmUpdateClientId: vmUpdateClientId(env.VM_UPDATE_SERVICE_CLIENT_ID ?? '', serviceClientId)
    }
  }
}
