# Usage report from the exporter (version 1)

The exporter on the agent VM (VM 100) reads Claude Code's session logs,
adds them up, and sends **totals only** — no prompts, no file names, no
text — to:

```
POST https://ops.sebaslive.xyz/api/agent-desk/ingest
CF-Access-Client-Id: <service token id>
CF-Access-Client-Secret: <service token secret>
Content-Type: application/json
```

Cloudflare Access checks the two headers and passes a signed token on to
the service, which accepts the report only if that token belongs to the
exporter's service token (`ACCESS_SERVICE_CLIENT_ID`). Anything else gets
403. Reports larger than 16 KB or with unknown values get 400.

```json
{
  "version": 1,
  "sentAt": "2026-12-16T12:00:00Z",
  "days": [{ "date": "2026-12-16", "tokens": 1234567, "sessions": 3 }],
  "repos": [{ "repo": "vanoorschot-dev/assistant", "tokens": 800000 }],
  "sessions24h": 3,
  "assistant": { "active": true, "lastActivityAt": "2026-12-16T11:59:10Z" },
  "reviewer": { "active": false, "lastActivityAt": "2026-12-16T10:02:00Z" }
}
```

| Field | Rules |
|---|---|
| `days` | at most 31; `date` as `YYYY-MM-DD`; whole numbers ≥ 0 |
| `repos` | at most 50; `owner/name` or `name`, letters, digits, `.`, `_`, `-` |
| `assistant`, `reviewer` | `active` true/false; `lastActivityAt` a time or `null` |

The `assistant` and `reviewer` fields are still checked, but the feed no
longer uses them: who is working comes from the agent events below, and
before the first event after a restart the desk says it has no news.
`repos` is checked and kept too, but not shown: it counts every session
under the folder it started in, so "by repo" is left out of
the feed until that is solved.

The latest report is kept in `/data/usage.json`, so a restart doesn't lose
it. Its tokens and sessions count the sessions on the agent VM only; the
owner feed says so. Only the owner feed has these numbers (`usage`); the
public feed shows only `sessions24h`, as the sessions count in the flow.

# Agent events

The Claude Code hooks, the status line and the doorbell on the agent VM post
one event each time something starts or stops, to:

```
POST https://ops.sebaslive.xyz/api/agent-desk/ingest/events
CF-Access-Client-Id: <service token id>
CF-Access-Client-Secret: <service token secret>
Content-Type: application/json
```

Same service token and same check as the usage report: anything else gets
403, a bad event 400, a good one 202. Every event is pushed to the live
stream at once. **Names and states only:** the service keeps the fields
below and drops everything else, so a prompt, tool input or file content in
a body never reaches a feed.

```json
{
  "kind": "subagent_start",
  "session": "5f0c2a1e-…",
  "agentType": "worker",
  "repo": "vanoorschot-dev/agent-desk",
  "at": "2026-12-18T07:30:00Z",
  "data": {}
}
```

| Field | Rules |
|---|---|
| `kind` | `session_start`, `session_end`, `subagent_start`, `subagent_stop`, `stop`, `doorbell_rang`, `doorbell_done` or `limits` |
| `session` | Claude Code's session id: letters, digits, `.`, `_`, `:`, `-`, at most 100. Needed for the first five kinds; may be `null` for the doorbell and limits |
| `agentType` | `worker`, `reviewer`, `security-officer`, `platform-optimizer` or `null` (any other subagent). The list is `SUBAGENT_ROLES` in `src/roles.js`. |
| `repo` | `owner/name`, `name` or `null` |
| `at` | when it happened; a time in the future counts as now |
| `data` | ignored, except for `limits` and `doorbell_done` |
| whole body | at most 4 KB |

`doorbell_done` keeps `data.result`: `ok` or `failed` (anything else is
kept as unknown). The doorbell sends it as `{"result": "ok"}` or
`{"result": "failed"}`.

How the desk reads them:

- **The Secretary** (`assistant`) works from `doorbell_rang` until
  `doorbell_done`, and in any session (also one Sebastiaan starts himself)
  while a subagent works, also a subagent that is no role on the desk.
  `session_start` alone is not work: after VM 100 restarts, Remote Control
  opens an empty session by itself.
- During a doorbell run any event from the agent VM is a sign of life (the
  doorbell can't say which session it started).
- **Worker**, **reviewer** and **security officer** work from their
  `subagent_start` until their `subagent_stop` or the session's
  `session_end`. A `stop` doesn't end them: it ends the main agent's turn,
  and a subagent started in the background goes on after it (its
  `SubagentStop` hook is async and can arrive later).
- A role that is working but has had no sign of life for 20 minutes shows
  as `stale` ("No sign of life for 25 min"): a lost stop event can't leave
  it busy forever.
- `doorbell_done` with `failed`: the Secretary shows "Last run failed"
  until the next `doorbell_rang`.
- A session or doorbell run without any event for 24 hours (a crash) is
  forgotten.
- The state lives in memory: after a restart a role says "No news" until an
  event about it arrives.
- The desk's status names the card the Secretary works on only while she
  works and exactly one card is In progress on the board without the label
  `needs-sebastiaan`; otherwise it names no card (see "Status" in
  `agent-desk-feed.md`).

## Plan limits

`kind: "limits"`, from Claude Code's status line (`rate_limits.five_hour`
and `rate_limits.seven_day`):

```json
{
  "kind": "limits",
  "session": null,
  "agentType": null,
  "repo": null,
  "at": "2026-12-18T07:30:00Z",
  "data": {
    "fiveHour": { "usedPct": 23.5, "resetsAt": "2026-12-18T10:00:00Z" },
    "sevenDay": { "usedPct": 41, "resetsAt": "2026-12-22T00:00:00Z" }
  }
}
```

`usedPct` is 0–100. A window may be left out or `null` (Claude Code leaves
it out until the session's first answer). Each event replaces the previous
limits; a window past its `resetsAt` shows as unknown. Only the owner feed
shows them.
