# agent-desk

The feed behind the agent desk on [sebaslive.xyz/agents](https://sebaslive.xyz/agents):
what the Claude agents on my home server are doing, read from GitHub,
Healthchecks.io and a usage report from the agent VM.

There are two feeds from one service:

- **Public** — for everyone on `sebaslive.xyz`. Private repo names, task
  text and server details are replaced before anything leaves the server.
  Titles are shown only when the bot or I wrote them; anyone else's is
  `an issue from someone else` or `a pull request from someone else`. One
  item that would still name a private repo is left out (and logged), and
  a final check refuses to serve a public feed that still names one.
- **Full** — only for me, on `ops.sebaslive.xyz` behind Cloudflare Access.
  The service checks Access's signed token itself (signature, audience,
  issuer, expiry, email), so a copied header doesn't work.

The page (in [HobbyHub](https://github.com/SebastiaanvanOorschot/HobbyHub))
never filters anything: what reaches a browser can be read by its user.

## Routes

All under `/api/agent-desk/`:

| Route | Who | What |
|---|---|---|
| `GET feed.json` | anyone | public feed; the full feed with my Access token |
| `GET stream` | anyone | the same feed, live (Server-Sent Events); format in `docs/agent-desk-feed.md` |
| `POST ingest` | the exporter (Access service token) | usage totals, format in `docs/ingest.md` |
| `POST ingest/events` | the agent VM (same service token) | agent events and plan limits, format in `docs/ingest.md` |
| `POST ingest/vm-update` | the VM 100 updater (its own Access service token) | the updater's state, owner feed only, format in `docs/ingest.md` |
| `POST github` | GitHub (signed with `GITHUB_WEBHOOK_SECRET`) | webhook: refreshes the repo it is about (for a pull request opened, reopened or closed also the watched repos whose current step is in it) |
| `GET healthz` | anyone | `200` once the first collection is done |

## Sources

| Source | How | Needs |
|---|---|---|
| GitHub | a webhook the moment something happens (that repo is read again; after a pull request also each watched repo with a hand-off whose current step is a pull request there), plus the REST API every 10 minutes (each watched repo, and the project board) as a safety net, with ETags (unchanged answers don't count against the limit) | a read-only fine-grained token per owner with the repository permissions Metadata, Contents, Issues, Pull requests, Actions and Commit statuses (for the `review-gate` status, in the repos of `GATE_REPOS`), and on the org's token the organization permission Projects (for the board, setting `BOARD`, default `vanoorschot-dev/1`); and the webhook secret |
| Healthchecks.io | status and 30-day flips of each check, except `vm 100 update message` (it sends the updater's approval message, so it is no server) | a read-only API key |
| Agent VM | the exporter posts totals from Claude Code's logs; hooks, the status line and the doorbell post agent events; the VM 100 updater posts its state | an Access service token, and the updater its own |

Every change (webhook, agent event, usage report, poll) is pushed to the
open streams at once.

Roles come from who did something: the bot `vanoorschot-assistant` is the
assistant (its reviews are the reviewer), commits with the PA's author email
are the PA, pull requests from the bot's fork are the assistant's, the rest
by me is me, and `github-actions[bot]` is the builder. The fork and the PA's
email count only for a pull request the bot or I opened: anyone can open one
from the bot's public fork, or write commits with that email.

The PA's tile shows only that the PA is working, never on what. The PA
keeps one open issue of mine in this repo, titled exactly `PA status`, whose
body has the line `PA last active: 2026-12-22T13:09:10Z` (UTC, to the
second, with the `Z`). The tile is working until 20 minutes after that time,
then idle; the rules are in `docs/agent-desk-feed.md` under "The PA".

## Settings

Environment variables; on VM 102 they live in `/etc/webserver/agent-desk.env`
(root-only). Template: `secrets.example/agent-desk.env` in `webserver`.
See `src/config.js` for every setting and its default.

| Setting | What |
|---|---|
| `GITHUB_WEBHOOK_SECRET` | The shared secret of the GitHub webhook. Without it the service refuses every delivery (503). |
| `POLL_SECONDS` | How often GitHub and Healthchecks are read anyway; default `600` (10 minutes). |
| `TIME_ZONE` | The time zone of clock times in the feed's texts, such as "your comment on HobbyHub#5 (01:07)"; default `Europe/Amsterdam`. An unknown zone stops the service at start with a clear message. |
| `GATE_REPOS` | The repos, as `owner/name,…`, where the `review-gate` workflow runs; default `vanoorschot-dev/assistant`. Only there does a green `review-gate` status, set by `github-actions[bot]`, give a Merge row, and only there is a pull request of the Secretary without a green gate on her `fixing` list. Elsewhere a Merge row comes from the hand-off: when its pull request's branch is on the bot's fork and its head commit is the one on its `READY TO MERGE:` line (the row shows its first 7 characters) (`docs/agent-desk-feed.md`, "Without the review gate"). Add a repo here only once its gate runs. |
| `PA_STATUS_REPO` | The repo, as `owner/name`, with the `PA status` issue the PA's tile is read from; default `vanoorschot-dev/agent-desk`. It must be one of the watched repos (`REPOS`); otherwise the PA is always idle. |
| `DEFAULT_BRANCHES` | The branch each watched repo merges into where it isn't `master`, as `owner/name:branch,…`; default `vanoorschot-dev/webserver:main`. A runbook link counts only on that branch. A pair without `:branch` stops the service at start. |
| `VM_UPDATE_SERVICE_CLIENT_ID` | The Client ID of the VM 100 updater's own Access service token (only the Client ID: the Client Secret stays on VM 100). Only that token may post `ingest/vm-update`. Unset or empty: nobody can, and the desk shows the update state as unknown. The installs the updater did are recorded in `updater-installs.json` in the data folder (`DATA_DIR`, default `/data`, next to `usage.json`), so they stay done after a restart. The same Client ID as `ACCESS_SERVICE_CLIENT_ID` stops the service at start: the exporter's token is shared and must not set the update state. |

### Setting up the GitHub webhook (Sebastiaan, once)

GitHub tells the desk about a change the moment it happens. The service
only believes a message that is signed with a secret you share with GitHub.

1. **Make a secret.** Let your password manager generate a random password
   of 32 characters or more (letters and digits). Save it there as
   "agent-desk webhook secret".
2. **Put it on the web VM (VM 102).** Open the settings file with
   `sudo nano /etc/webserver/agent-desk.env`, add one line at the end:
   `GITHUB_WEBHOOK_SECRET=` followed directly by the secret (no spaces, no
   quotes), save with Ctrl+O, Enter, and close with Ctrl+X.
   Check: `sudo grep -c GITHUB_WEBHOOK_SECRET /etc/webserver/agent-desk.env`
   prints `1` (it counts the line without showing the secret).
3. **Restart agent-desk so it reads the file again.** In the folder of the
   webserver stack: `sudo docker compose up -d agent-desk`. (A plain
   `docker compose restart` does not read the env file again.)
4. **Add the webhook in GitHub**, for the organization:
   github.com → vanoorschot-dev → Settings → Webhooks → Add webhook.
   - Payload URL: `https://sebaslive.xyz/api/agent-desk/github`
   - Content type: `application/json`
   - Secret: the secret from step 1
   - "Let me select individual events", and tick only: **Issues**,
     **Issue comments**, **Pull requests**, **Pull request reviews**,
     **Workflow runs**
   - Active: on. Then "Add webhook".
5. **Repos under your own account** (such as `SebastiaanvanOorschot/HobbyHub`)
   are not part of the organization, and a personal account has no
   account-wide webhook. Add the same webhook in each such repo:
   the repo → Settings → Webhooks → Add webhook, same five fields.
6. **Check.** In the webhook's "Recent Deliveries" tab, GitHub's first
   message (`ping`) shows response `202`. Then comment on any issue in a
   watched repo: a new delivery with `202` appears and the desk changes
   within seconds. A `401` means the secret in GitHub and on VM 102 differ;
   a `503` means the service doesn't have the secret (steps 2 and 3).

## Develop

Node 22, no dependencies.

```bash
npm test                # all tests
npm run test:coverage   # with coverage (writes lcov.info)
```
