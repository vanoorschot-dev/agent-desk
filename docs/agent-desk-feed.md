# Agent desk feed (version 1)

The feed this service builds for the agent desk page in HobbyHub. The same
text lives in HobbyHub's `docs/agent-desk-feed.md`; a change to the format
is a change in both repos.

## Two ways to read it

- `GET /api/agent-desk/feed.json` — the feed once (first paint, fallback).
- `GET /api/agent-desk/stream` — the feed live, as Server-Sent Events
  (read it with the browser's `EventSource`):
  - on connect, and again on every change: `event: feed` with `data:` the
    same JSON as `feed.json`, on one line;
  - every 25 s a `: ping` comment line, so Cloudflare doesn't close a quiet
    connection (`EventSource` ignores it);
  - headers `Content-Type: text/event-stream` and `Cache-Control: no-cache`;
  - before the service has collected anything the stream stays open and
    sends the first feed as soon as there is one;
  - an owner stream closes when the Access token behind it expires;
    `EventSource` reconnects by itself and is checked again.

**The server decides what is in it**, for both routes in the same way: on
`sebaslive.xyz` the public feed, with private repo names, task text and
server details already replaced; on `ops.sebaslive.xyz` (behind Cloudflare
Access, with Sebastiaan's account) the full feed. The page never hides
private data itself: whatever reaches the browser can be read in its network
tab.

Anyone with a GitHub account can open an issue or a pull request on a
public repo, so the public feed shows a title only when the bot
(`vanoorschot-assistant`) or Sebastiaan (the PA pushes as him) wrote it.
Anyone else's title shows as `an issue from someone else` or
`a pull request from someone else`: on a task tile, in an `activity` line
(also for a pull request Sebastiaan merged) and in the `thread` title. Such a
pull request is never the team's work, also when it comes from a branch of
the bot's public fork: its opening is no team member's line in the story or
in `activity`, and it never makes the Secretary's status or a tile
`working`. The owner feed keeps the real titles.

A public repo's own text can name a private repo too (a pull request title
or a branch name). The public feed then shows that line without its title
or branch, and a task tile as `private task`. Every repo the service knows
from its settings (`REPOS`, `GATE_REPOS`, `DEFAULT_BRANCHES`) that isn't
watched and loaded as public counts as private here, as its privacy is
unknown; a watched repo uses its real privacy once it loads. A public repo
whose own name names a private repo is shown as a private one. An item that
would still name a private repo (an `activity` line, the `thread`) is left
out of the public feed, and logged once, while the rest is served.

As a last step every public feed is checked for private repo names. If the check
fails, the server keeps the previous public feed. Right after a start there
is none yet: then it serves a **starting feed**, in the same shape, with no
repo data, `status.text` and `latest.text` `the desk is starting`, and logs
why. The owner feed is always the new one.

## Shape

All times are ISO 8601 strings in UTC. Fields marked *owner* are empty,
redacted or absent in the public feed.

| Field | Type | Notes |
|---|---|---|
| `version` | `1` | The page ignores any other version. |
| `viewer` | `"public"` \| `"owner"` | Which feed this is. |
| `generatedAt` | time | |
| `status` | `{ state: "working" \| "idle", text }` | Pill in the header and on the card. |
| `latest` | `{ text, at }` | Last line on the homepage card. |
| `stats` | `{ tasksDone7d, prsMerged7d, waiting, roles, uptime30d }` | Numbers; `uptime30d` in percent, or `null` while unknown (shown as —). `roles` counts the flow without Sebastiaan: the Secretary, the subagent roles and the builder. |
| `waiting` | `[{ kind, title, meta, at, url, action, lookFirst? }]` | *owner*: Sebastiaan's next steps, at most 5; `[]` in the public feed. See "Your next step" below. (The field keeps its old name, so a page that draws `title`, `meta`, `url` and `action` keeps working.) `lookFirst` is only on a `step` row with a picture to look at first, see "Look first" below. |
| `waitingNotShown` | number | *owner*: how many next steps are past the first 5; `0` in the public feed. `stats.waiting` is not the total: it leaves out `drag` rows. |
| `fixing` | `[{ text, at, url }]` | *owner*: the Secretary's pull requests in a repo with the review gate that can't be merged yet, oldest first; `[]` in the public feed. See "Your next step" below. |
| `held` | `[{ text, at, url }]` | *owner*: steps that would be Sebastiaan's but have to wait, shown under the Secretary, longest waiting first; `[]` in the public feed. See "Your next step" below. |
| `map.pillar` | `{ roles, sessions, working }` | `roles` as `stats.roles`. |
| `map.agents` | `[{ id, name, note?, side: "left" \| "right", state, since, status, star? }]` | See "Agents" below. |
| `map.flow` | `[id]` | The agent ids of the flow row, left to right: `me`, `assistant`, the subagent roles, `builder`. A new role appears here by itself. |
| `map.groups` | `[{ side, label, repos: [{ name, agent, tasks: [{ text, status, state }] }] }]` | One group per side. `agent` is an agent `id`; at most 2 tasks per repo are drawn. Private names *owner*. |
| `map.links` | `[{ from, to, kind: "review" }]` | Dashed lines between agents. |
| `activity` | `[{ at, role, who, text }]` | GitHub activity, newest first. `role`: `me`, `pa`, `assistant`, `reviewer`, `builder`, `server`. |
| `recent` | `[{ at, who, text }]` | The last 20 agent events, newest first. See "Recent" below. |
| `usage` | `{ days: [{ date, tokens }], sessions, tokens, tokensScope, splitLabel, split: [{ name, pct }], limits? }` | *owner*: only in the owner feed; the public feed has no `usage` field at all, see "Usage" below. `date` is `YYYY-MM-DD`. `tokensScope` says what the numbers count: `sessions on the agent VM only`. `split` is `[]` and `splitLabel` `by repo: not known yet` until the exporter can tell repos apart. `limits`: see "Plan limits" below. |
| `vmUpdate` | `{ state, mode, requestShort, installedShort, reason, checkedAt, look, marker, text }` | *owner*: only in the owner feed; the public feed has no `vmUpdate` field at all. The VM 100 updater's state, see "VM 100 update" below. |
| `thread` | `{ title, url \| null, messages: [{ at, role, who, text }] }` | One finished task: the newest merged pull request. A public repo's story that names a private repo (in its title or a comment) is skipped for the next newest, with one log line. Text *owner*. |
| `health` | `[{ name, ok, text }]` | Server tiles: one per Healthchecks check, except `vm 100 update message` (exactly that name), which sends the updater's approval message and goes down after every message by design. Details *owner*. |

### Status

`status.state` is `working` while any agent works (the Secretary, a
subagent role or the builder), otherwise `idle`. `status.text` is:

- `working on HobbyHub#12` while the Secretary works and exactly one card
  is In progress on the board without the label `needs-sebastiaan` (a card
  with it waits for Sebastiaan's answer), in a watched repo (only there the
  label is known). In the public feed a card in a private repo shows as
  `working on 1 task`, never with its repo's name.
- `2 agents working` otherwise while something works: no card In
  progress, more than one, or the board can't be read. An open issue or
  pull request by the bot alone is never named.
- `idle` when nothing works.

### Agents

| `id` | `state` comes from |
|---|---|
| `assistant` (the Secretary) | the agent events: working during a doorbell run (`doorbell_rang` until `doorbell_done`), and in any session while a subagent works. A session that only started is not work. |
| `worker`, `reviewer`, `security-officer`, `platform-optimizer` | the agent events: working from their `subagent_start` until their `subagent_stop` or the end of the session. The subagent roles come from one list in this service (`src/roles.js`). |
| `builder` | GitHub Actions runs of the private repos |
| `pa` | the `PA status` issue (see "The PA" below): `working` until 20 minutes after the PA's last active time, then `idle`; never `stale` |
| `me` | always `waiting`; `status` says how many items wait |

`state` is one of:

- `working` — started and not stopped yet;
- `idle` — not working;
- `waiting` — Sebastiaan, with items waiting for him;
- `stale` — working, but no sign of life for 20 minutes: probably a lost
  stop event, so the page shouldn't look confidently busy.

When Sebastiaan answered after the label and the next doorbell run picks
it up, the Secretary is `idle` and `status` says it is queued (see below).

`status` is the line under the name, in plain words:

| When | `status` |
|---|---|
| working | `working`, `reviewing`, `checking security`, `looking over the factory`, `testing` |
| `stale` | `No sign of life for 35 min` (the real time since the last event; pushed again whenever the text changes: every minute, after an hour every hour) |
| the Secretary, queued (`state` is `idle`) | owner: `queued: your comment on HobbyHub#5 (01:07), starts at the next doorbell run` (clock time in `TIME_ZONE`); public: `queued: an answer from Sebastiaan, starts at the next doorbell run` |
| the Secretary's last doorbell run failed | `Last run failed`, until the next run starts |
| idle | `idle 12 min` |
| nothing known since the desk restarted | `No news` |

`since` is when `state` last changed (for `stale`: 20 minutes after the last
sign of life; for the queued Secretary: Sebastiaan's answer, owner only), or
`null` while unknown, e.g. right after a restart, and for the queued
Secretary in the public feed.

### The PA

The Claude app sends no events, so the PA says when it was last active in
the body of one issue: open, in the PA status repo (setting
`PA_STATUS_REPO`, default `vanoorschot-dev/agent-desk`, which must be one of
the watched `REPOS`), titled exactly `PA status` and opened by Sebastiaan.
The body has one line, exactly:

```
PA last active: 2026-12-22T13:09:10Z
```

The time is UTC, to the second, with the `Z` (no fractions, no offset). The
line may have spaces around it; anything else on the line, a second
`PA last active:` line, or a date that doesn't exist makes it unreadable.

- `working` from that time until 20 minutes after it. `since` is that time,
  `status` is `working`.
- `idle` otherwise. `since` is the later of when those 20 minutes ended and
  the PA's last commit (by its author email), `status` is `idle 12 min`, or
  `idle` while neither is known.
- A time in the future, by the desk's clock, is `idle` until the clock
  reaches it; from then on it counts as above.
- `idle` too when the line is missing or unreadable, when there is no such
  issue, or when two or more of Sebastiaan's open issues have that title.
  An issue with that title by anyone else doesn't count. Only the body
  counts, never a comment: anyone can comment on a public repo.
- The PA's tile goes idle by itself: the feed is pushed again when the 20
  minutes end (and when the clock reaches a time in the future), without
  waiting for a poll. An edit of the body reaches the desk through the
  webhook's `issues` event, or at the next poll.
- The feed shows only the state and these times, in both feeds: nothing of
  the issue's text. The issue itself is never a task tile, a next-step row,
  a `held` line or an `activity` line.

### Your next step

Each row is one action with at most one button, and only something
Sebastiaan can do now, without waiting for anything. The rows come in this
order, and within a kind longest waiting first (`drag` keeps the board's
order):

| `kind` | When | `title` starts with | `action` | `url` |
|---|---|---|---|---|
| `merge` | An open pull request by the bot or Sebastiaan, in a repo where the review gate runs, whose commit status `review-gate` on its head commit, set by `github-actions[bot]`, is `success`. `meta` says `review-gate green · check the verdicts on <repo>#<n> first`, with the issue of its first closing reference (the one the gate reads), or `the pull request` when it has none. In a repo where the gate doesn't run: the pull request of a hand-off without a `Your steps:` block (or with every step done) on an issue with the label, or on the labelled pull request itself, when its head commit is exactly the full sha on the hand-off's `READY TO MERGE:` line (see "Without the review gate" below); `meta` then says `<repo> has no review gate · check the verdicts on <repo>#<n> first · merge only if the newest commit is <sha>`, with the item that has the hand-off and the first 7 characters of its sha. A draft too: `meta` then also says to click Ready for review first. | `Merge PR` | `Merge` | the pull request |
| `open` | An issue with the label whose newest bot comment is the hand-off (its first line starts with `READY TO MERGE:`), that hand-off has a compare link, and no pull request is open for it yet | `Open the pull request for` | `Open PR` | the link from the hand-off, exactly as written (see below) |
| `step` | An issue with the label whose newest bot comment is the hand-off, and that hand-off has a `Your steps:` block (see below): its first step GitHub doesn't show as done. It takes the place of the issue's `open` or `merge` row. It may have a second button, `lookFirst` (see "Look first" below). | the step's own words from the hand-off; `meta` is `step <n> of <count> in the hand-off on <repo>#<n> — <title>` | `Open` | the step's link (see below) |
| `answer` | Anything with the label whose newest bot comment is not the hand-off | `Answer <repo>#<n> — <first line of that comment>` (the item's title when the bot has no comment); `meta` is the item's title | `Answer` | the bot's newest comment (the item if there is none) |
| `install` | An issue with the label `needs-install` that is closed (the merge closed it), or a pull request with that label that is merged. An open one gives no row yet: the install comes after the merge. Only one at a time (see below). By hand, `meta` says what ends the row: `… post your report starting with "Installed" (or "Install failed" if it didn't work) on <repo>#<n>`. Through the VM 100 updater, see "Installs through the updater" below. | by hand: `Desktop session: install <repo>#<n> by hand` (`and <repo>#<n>` for each item it also covers, before `by hand`); through the updater: `VM 100 updater: install <repo>#<n>` | by hand, and a version the updater put back: `Runbook`; waiting for the updater: `null` | by hand, and a version the updater put back: the runbook step from the bot (see below); waiting for the updater: `null` |
| `card` | An open issue or pull request with the label whose newest bot comment is the hand-off, that got none of the rows above, no `held` line and no queued answer, and neither it nor (for an issue) its pull requests (those that close it, the one from the branch of its compare link, the one on its `Merge here:` line) are on the `fixing` list: the desk can't tell his step, so a finished hand-off never goes unseen. `meta` is the item's title | `Look at <repo>#<n>: handed off, but the desk can't tell your step` | `Card` | the issue or pull request |
| `drag` | One of the top 2 cards in the board's Backlog column whose "blocked by" issues are all closed | `Drag <repo>#<n> to Ready` | `Board` | the board |

A row without a link has `url` and `action` `null`: no button rather than a
link the desk made up.

- **Only what he can do now.** A `merge`, `open`, `step`, `install` or `card`
  row that has to wait is not his: it goes on the Secretary's list `held`, as
  `<what it would ask>: <why>`, for example
  `open the pull request for HobbyHub#952: blocked by HobbyHub#950`. It
  has to wait when:
  - an open issue blocks it ("blocked by", GitHub's issue dependencies, on
    the issue itself; for `merge`, on the labelled issues it closes):
    `blocked by <repo>#<n>`; when GitHub doesn't answer that read:
    `could not read what blocks it on GitHub`;
  - its card (the issue's, or the pull request's) is In progress on the
    board: `the Secretary is still working on it (card In progress)`. When
    the board can't be read, no card is known to be In progress;
  - for `install`: another install comes first (below), or the item has no
    hand-off by the bot in the last 30 days of comments: `no hand-off yet`;
  - for `step`: its pull request was closed without merging, or its review
    gate isn't green yet (see "Your steps");
  - for `merge` in a repo without the gate: another labelled item on the
    row (the pull request itself, or an issue it closes, which the merge
    closes too) has a question as the bot's newest comment:
    `<repo>#<n> has a question first` (its `answer` row stays his), or a
    hand-off with another sha: `<repo>#<n> has another hand-off`; or its
    head commit is another one than the sha on the hand-off's
    `READY TO MERGE:` line, or that line has no full sha:
    `its head commit is not the one reviewed`.

  An `answer` row is never held: answering is what the Secretary waits for.
- **One install at a time.** Items with `needs-install` whose runbook link
  is the same file (the part before `#`) are one row, for the newest merged
  one, naming the others. Of those rows only the one whose change got in
  first (merged, or closed for an issue) is his; the others are `held` with
  `waits for <repo>#<n> to be installed first`. An item leaves its row as
  soon as the desk reads his report on it, and at the latest when the
  Secretary takes `needs-install` off; the next install is then his at once.
- **His install report** ends an item's install row when it is a comment on
  that item (each item looks only at its own comments) that:
  - is by Sebastiaan (his login, in any case); anyone else's doesn't count;
  - starts with `Installed` or `**Installed**`, after optional whitespace,
    as a word of its own: `Installed.`, `Installed:` and
    `Installed on VM 102` count, `Installedx` and `Installed` further down
    the text don't. The case counts: `installed` doesn't;
  - is newer than when `needs-install` was last set. When that time is
    unknown (not on the newest page of the item's events), no report counts
    and the row stays, as a report may be from an earlier install.

  Only the start counts: any report that starts with `Installed` ends the
  row, whatever it says further on (`Installed, but step 3 failed` too). A
  report of a failed install starts with `Install failed`, as the row's
  `meta` says: that leaves the row. The row comes back when
  `needs-install` is set again (taken off and put back): the label is then
  newer than the report.

  The report is only seen among the comments the desk reads: the newest
  page (up to 100) of those from the last 30 days. A report outside that
  leaves the row until the Secretary takes the label off. The desk reads
  the report at the webhook for the comment, or at the next poll.

- **Installs through the updater.** Every install is by hand, with the row
  and the report above, unless **all** of these hold; then the VM 100
  updater installs it, and the item leaves its row without a report:
  1. the item is in `vanoorschot-dev/assistant`;
  2. the bot's newest hand-off on it (a comment by the bot whose first line
     starts with `READY TO MERGE:`) has a line exactly `Install by: updater`
     directly below its `Install:` line. Only the bot's own comment counts,
     never anyone else's, and only its newest hand-off;
  3. its merged pull request is found: for a pull request with the label,
     itself; for an issue, the one on the hand-off's `Merge here:` line (in
     the same repo), or else the only merged one from the branch of the
     hand-off's compare link, and its description must close the issue.
     Its merge commit comes from GitHub's API, never from a comment;
  4. every file that pull request changed, and every file it renamed one
     from (GitHub's list of its files, all pages, which must be as long as
     GitHub's own count of changed files, so a list that may be cut off is
     refused), is the updater's own file
     `projects/agent-factory/results/doorbell/secretary-doorbell`, a test
     `projects/agent-factory/results/doorbell/test_*.py`, or a file ending
     in `.md` that is no runbook: not one whose file name starts with
     `runbook` (`runbook.md`, `runbook-x.md`, any case), nor one in a folder
     whose name does, because a runbook can carry a step by hand. This list
     is fixed in the desk's code, never taken from a hand-off or the repo;
  5. the update state (see "VM 100 update") is not unknown, and GitHub's
     compare of `<merge commit>...<installedCommit>` says `ahead` or
     `identical`: the installed commit contains the merge commit.

  **Once done, it stays done.** The moment all five held, the desk records
  the item (repo, number, merge commit) in `updater-installs.json` in its
  data folder (`docs/ingest.md`), and from then on it has no row, whatever
  the live state says (unknown after a restart of the desk or while VM 100
  is down) and also when the hand-off is no longer among the comments read
  (after 30 days). The record no longer counts when `needs-install` is set
  again after it, when the item names another merge commit, or when the
  bot's newest hand-off among the comments read is newer than the record
  and doesn't go through the updater (1–4 don't hold for it: a later
  install by hand on the same item): then the rows below apply again. A
  missing or unreadable file is nothing recorded.

  When 1–4 hold and GitHub says 5 doesn't yet (`behind` or `diverged`), the
  row is `VM 100 updater: install <repo>#<n> — <title>`, with `meta`
  `goes through the VM 100 updater: it waits for your passkey approval in
  its message; the row leaves once the updater reports it installed`, and
  no button: the approval is in the updater's message, never on the desk.
  While the state is `put_back` and GitHub's compare says its
  `requestCommit` contains the merge commit (this version was the one put
  back), the updater won't ask for it again: `meta` is then
  `the VM 100 updater put this version back and will not ask for it again;
  see the runbook`, with the `Runbook` button of the hand-off's runbook
  step (none without one).
  In every other case (a check fails, GitHub doesn't answer, the state is
  unknown) the row is by hand. A row for several items of the same runbook
  goes through the updater only when every one of them does. The compares
  are asked once per merge commit and commit of the state: after a poll, a
  webhook, or a new state from the updater.

  The public feed has no rows, and its count `stats.waiting` uses only the
  recorded installs, never the live state: it doesn't change when the
  state turns unknown, so it can't tell whether the updater is alive.

- **The gate decides which pull requests are shown**, not whether to merge:
  green only says the Secretary handed off this commit, so `meta` sends
  Sebastiaan to the verdicts first. The gate counts only in the repos where
  it runs (setting `GATE_REPOS`, default `vanoorschot-dev/assistant`), and
  only a status set by `github-actions[bot]`; anyone with write access can
  set a status of that name, and such a status is treated as missing. In
  those repos a pull request whose `review-gate` is red (`failure`,
  `error`), `pending` or missing is never his, whatever its hand-off says.
  When it is the Secretary's (opened by the bot or Sebastiaan from a
  branch of the bot's fork), it goes on her list, `fixing`, as
  `fixing PR <repo>#<n>: <reason>`, where the reason is the status's
  description, `no review-gate status yet`, or
  `review-gate could not be read (…)` when GitHub doesn't show it.
  A hand-off whose pull request is open but not green gives him no row.
- **Without the review gate** (a repo not in `GATE_REPOS`) no status counts
  and its pull requests are never on `fixing`. The hand-off says what he
  merges instead: an issue with the label whose newest bot comment is the
  hand-off, without a `Your steps:` block (or with every step done), gives a
  `merge` row for the pull request on its `Merge here:` line (the line
  below `READY TO MERGE:`, read as for "Look first" below) when that one is
  open; without one there, for one of its own pull requests (one that
  closes it, or from the branch of its compare link). That pull request
  must be opened by the bot or Sebastiaan from a branch on the bot's fork
  (`vanoorschot-assistant:…`, also when Sebastiaan opened it from the
  compare link); one from another branch, or a stranger's, never gives a
  `merge` row. It must be in a repo without the gate. Its head commit
  must be exactly the 40-character sha right after `READY TO MERGE:`;
  otherwise the row is `held` (above). The desk reads GitHub only now and
  then, so `meta` names the first 7 characters of that sha to compare
  before merging. The issue may be in another repo
  than the pull request, so a public repo's pull request can be merged from
  a hand-off on a private issue; the row's `meta` names that issue. In a
  private repo the hand-off first gives the `open` row; once a pull request
  from its compare branch is open, the `merge` row. A pull request with the
  label and the hand-off on itself is its own: its head must be the sha of
  its own hand-off, and that hand-off must have no step still to do (then
  the `card` row). After the merge the pull request is no longer open and
  its `merge` row is gone; an issue in another repo that is still open then
  shows a `card` row until the Secretary posts her next comment or the
  issue is closed.
- **The link to open a pull request** is the first non-empty line below the
  last line that says "Open the pull request here" in the hand-off (the
  text above may quote those words), used as written, with its
  query (`?quick_pull=1&title=…&body=Closes+%23<n>`). It counts only from
  the bot, only if the part before `?` starts with
  `https://github.com/vanoorschot-dev/`, points to the same repo, compares a
  branch of the bot (`...vanoorschot-assistant:…`) and has no `.` or `..`
  path segments (a browser would rewrite those to another address), only
  if the query has nothing but letters, digits and `_.~%+=&-`, only the
  keys `quick_pull`, `title` and `body`, each at most once (another key,
  such as `labels`, would set more than the title and description), and
  only if the decoded `body` closes this issue first in both ways it is
  read: the review gate's own pattern (a keyword, whitespace, then `#<n>`
  of the same repo; `Closes: #12` and `owner/repo#12` don't count for it)
  must find this issue first, and so must GitHub's wider reading (`Closes`,
  `Fixes`, `Resolves` and their other forms, also with `:`, `owner/repo#12`
  or an issue URL). Otherwise the `open` row has no button. A hand-off
  without any compare link (the pull request already exists) gives no
  `open` row.
- **Your steps.** A hand-off may list his steps, in the order to do them:
  a line that is exactly `Your steps:`, then lines `1. <action>: <link>`,
  `2. …`, numbered from 1 without gaps; the block ends at the first line
  that isn't the next number. The link is the last word of a line
  (`<…>` around it is allowed); the row's `title` is the words before it,
  as written, without the `:`, cut at 160 characters. When the heading
  appears twice, the last one counts. The row shows the first step that
  GitHub doesn't show as done, never a later one:
  - a link to a pull request (`…/pull/<n>`, also a tab or anchor of it) is
    done once that pull request is merged. Closed without merging, it is
    not done and the row is `held` with `closed without merging` (there is
    nothing left for him to merge). Still open in a repo where the review
    gate runs (`GATE_REPOS`), it is `held` with
    `review-gate not green yet (<reason>)` until its `review-gate` status is
    green, read as for the `merge` row;
  - a compare link is done once an open or merged pull request exists for
    its branch (one closed without merging doesn't count);
  - any other step can't be checked, so it stays the current step until a
    new hand-off replaces the block. A failed read also counts as not done.

  A step's pull request may be in another repo than the hand-off. After a
  `pull_request` webhook from a repo for a pull request opened, reopened
  or closed (a merge is a close), the desk reads that repo again and also
  every other watched repo with a hand-off whose current step is a pull
  request or compare link in it, so the next step shows without waiting
  for the poll. Only repos in `REPOS` are read: a link to any other repo
  never makes the desk read it. Other `pull_request` actions (a push to
  it, an edit, a label, …) and the other webhook events re-read only their
  own repo.

  When every step is done, the issue gives the rows it would give without
  a block (a `merge` once its pull request's gate is green, or without the
  gate once its head is the commit reviewed). A link is a
  button only on `https://github.com` under `vanoorschot-dev` (also
  `/orgs/vanoorschot-dev/…`) or Sebastiaan's account, written as a browser
  would keep it (no `.` or `..` segments, encoded or not), without a user
  name, password or port, and without a query, except a compare page of the
  org's repos that compares a branch of the bot and has only the keys
  `quick_pull`, `title` and `body`, each at most once. A compare page in the
  hand-off's own repo must pass the same check as the `open` row's link:
  its decoded `body` closes this issue first, for the review gate's pattern
  and for GitHub's wider reading. A compare page in another repo may close
  nothing at all: neither GitHub's reading (also `Closes: #12`,
  `owner/repo#12` or an issue URL) nor the gate's pattern may find a
  reference in its `body`. Otherwise the step keeps its words without a
  button, and isn't checked on GitHub.
- **Look first.** A hand-off for a HobbyHub pull request that changes the
  page has a picture of it: its second line (the first below
  `READY TO MERGE:`) is `Merge here: <pull request>`, and directly below it
  is a line `Look first: <link>`. The `step` row whose link is that pull
  request (also a tab of it, such as `/files`) gets the link as `lookFirst`,
  a second button next to its own. It is no step of its own: the desk can't
  see whether he looked, so it never makes the step wait or done. It
  counts only when both lines are exactly in that place and form, with
  nothing else on them but spaces after the link: `Merge here:` names
  `https://github.com/vanoorschot-dev/<repo>/pull/<n>` (no tab, query or
  anchor), and the link is exactly
  `https://github.com/vanoorschot-dev/HobbyHub/actions/runs/<digits>/artifacts/<digits>`
  (no query, anchor, `.` or `..` segment, `http:`, other repo or owner).
  Otherwise, or on any other row, there is no `lookFirst` field at all. The
  page checks the same form again before it draws the button. The public
  feed has no rows, so never a `lookFirst`.
- **The runbook step** is a line `Install: <link>` in the bot's newest
  comment that has one, read from the last 30 days of comments. The link
  must be a file on the default branch of a watched repo of the org,
  `https://github.com/vanoorschot-dev/<repo>/blob/<default branch>/<path>`,
  optionally with an `#anchor`, written as a browser would keep it and
  without a query. The default branch is `master`, or what the setting
  `DEFAULT_BRANCHES` says (default: `main` for `webserver`). A commit, another
  branch, a compare page or an issue doesn't count: GitHub shows a fork's
  commits and every branch under the org's address too, and that text may
  not be reviewed.
- **The board** is read once per poll (the webhook doesn't bring board
  changes), for its Backlog cards and its cards In progress. "Blocked by"
  comes from GitHub's issue dependencies. Draft cards and pull requests on
  the board are never suggested. When the board can't be read there are no
  `drag` rows and no card is known to be In progress, and the service logs
  that once until a read works again.
- Only the first 10 000 characters of a comment are searched.
- An issue and the pull request that closes it (`Closes #12` or
  `Closes owner/repo#12` in its description, or the branch of the issue's
  compare link) are one `merge` row; `meta` then says `closes <repo>#<number>`,
  naming every labelled issue it closes. Only pull requests opened by the
  bot or Sebastiaan (their author, not the branch they come from) are
  joined to an issue: anyone can open one on a public repo, also from a
  branch of the bot's public fork. Someone else's pull request is shown
  only if it has the label itself (as `answer`), and without the label its
  comments and reviews are not read.
- `at` is how long it has really been waiting: since the label was set, and
  for a pull request to merge not before it was opened; for `install` since
  the `needs-install` label was set; for `drag` when the card last changed
  on the board. A label time comes from the newest page of the item's
  events; if it isn't there, it is unknown and `at` is when the item was
  opened.
- A comment or review by Sebastiaan after the label takes a `merge`,
  `open`, `step`, `answer` or `card` row off the list at once (the doorbell
  removes the label only at its next run); the Secretary's status says it is
  queued. Without a known label time an item is never taken off this way.
- `stats.waiting` counts the `merge`, `open`, `step`, `answer`, `install`
  and `card` rows, in both feeds; `drag` rows are suggestions and don't
  count, nor do `held` lines. The `me` agent's `status` (`3 waiting`) and
  `since` use the same rows. The public feed has no rows, no `fixing` or
  `held` lines, no step text and no links.

### VM 100 update

`vmUpdate` is in the owner feed only. The public feed, the public stream and
the starting feed have no `vmUpdate` field, no empty one, and no push when
the state changes. It comes from the updater itself (`docs/ingest.md`,
"The VM 100 update state"), and is information only: the page shows no
button for it, and nothing in it is a code, a link or a commit title.

- `state`: one of the updater's seven states, or `unknown` when none came,
  or the last one was checked more than 5 minutes ago or more than 1 minute
  ahead of the desk's clock. An unknown state has `mode`, `requestShort`,
  `installedShort`, `reason` and `checkedAt` `null`, and never says
  installed.
- `mode`: `install`, `dry-run`, `test` or `null`, as sent.
- `requestShort`, `installedShort`: the first 7 characters of the request's
  and the installed commit, or `null`.
- `reason`: the updater's reason code, or `null`.
- `checkedAt`: when the updater last confirmed this state, or `null`.
- `look`: how the page draws it: `grey`, `quiet`, `amber`, `neutral` or
  `red`.
- `marker`: `test` or `dry run` for those modes (not with `idle`), else
  `null`. The page shows it clearly: a test or dry run must never look like
  an install. Its `text` starts with `TEST · ` or `DRY RUN · ` too.
- `text`: the line to show, ready made (clock times in `TIME_ZONE`):

| `state` | `look` | `text` |
|---|---|---|
| `unknown` | `grey` | `VM 100 update: state unknown` |
| `idle` | `quiet` | `VM 100 update: nothing waiting` |
| `waiting`, mode `install` | `amber` | `A VM 100 update waits for your passkey: check the code and the commit list in the message before you approve · request 0123456` (no card title: one request can hold the commits of several cards) |
| `waiting`, mode `test` or `dry-run` | `amber` | `TEST · A VM 100 test run (not an install) waits for your passkey: …` or `DRY RUN · A VM 100 dry run (not an install) waits for your passkey: …` |
| `installing` | `neutral` | `VM 100 update: installing` |
| `installed` | `quiet` | `VM 100 update: installed 89abcde (checked 09:00)`: the time the updater last checked the state (`checkedAt`), not when it installed |
| `failed` | `red` | `VM 100 update failed: <reason>` |
| `put_back` | `red` | `VM 100 update put back: <reason>` |
| `cancelled` | `quiet` | `VM 100 update cancelled: <reason> (checked 09:00)` |

`<reason>` is a few fixed words per code: `check_failed` the checks failed,
`check_not_started` the checks did not start, `answer_refused` the approval
was refused, `expired` the request expired, `master_changed` master changed
in the meantime, `unreachable` something could not be reached, `other`
another reason, and `no reason given` without one.

### Recent

What the agents just did, from their events: `who` is `assistant`,
`worker`, `reviewer`, `security-officer`, `platform-optimizer` or
`doorbell`; `text` is a short line such as `started working in HobbyHub`,
`started a round`, `finished`, `run finished` or `run failed`. In the
public feed a private repo shows as `a private repo`. Names and states
only: no prompts, tool input or file contents ever reach the service.

### Usage

Usage numbers are not for public view: `usage` (tokens per day, the 14-day
session and token totals, and the plan limits) is in the owner feed only.
The public feed, the public stream and the starting feed leave the whole
field out, so no token count, 14-day session total or limit ever reaches a
visitor's browser. The sessions count in `map.pillar.sessions` is not
usage: it shows activity on the map and stays in both feeds.

### Plan limits

`usage.limits` is in the owner feed only, like all of `usage`, also when the
limits are known, so no percentage, reset time or `asOf` ever reaches a
visitor's browser. In the owner feed it is `{ fiveHour, sevenDay, asOf }`:

- `fiveHour`, `sevenDay`: `{ usedPct, resetsAt }` or `null` while unknown
  (not sent yet, or past its reset time). `usedPct` is 0–100.
- `asOf`: when the agent VM last sent the limits, or `null`.

They come from Claude Code's status line in the agent sessions, so they are
"as of" the last agent session. They are the subscription's limits, so they
most likely include use in the Claude app too (not checked yet).
