# agent-desk

Feed service for the agent desk on sebaslive.xyz. Read README.md first.

## Rules

- Node 22, **no dependencies**. Use Node's own modules (`node:http`,
  `node:crypto`, `node:test`, `fetch`). Adding a package needs Sebastiaan's OK.
- The public feed may never contain a private repo's name, task text or
  server details. Everything private goes through `priv()` in `src/feed.js`,
  and `assertNoPrivateNames` stays the last step before a feed is served.
  Any change to the feed gets a test that checks the public version.
- Never filter in the page: the server decides public or full.
- Full feed only for a verified Access token with Sebastiaan's email.
  `ingest` and `ingest/events` only for the exporter's token;
  `ingest/vm-update` only for the VM 100 updater's own token
  (`VM_UPDATE_SERVICE_CLIENT_ID`), never the exporter's. Don't loosen these
  checks.
- No secrets in code, tests or logs. Settings come from the environment.
- The feed format is shared with HobbyHub (`docs/agent-desk-feed.md` there).
  A change to it is a change in both repos.

## Deploy

Merge to `master` → GitHub builds `ghcr.io/vanoorschot-dev/agent-desk` →
the web VM pulls it within minutes (stack in `vanoorschot-dev/webserver`).
