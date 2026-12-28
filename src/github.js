// Reads what happened in the watched repos through GitHub's REST API, with a
// read-only token per owner. Uses ETags, so unchanged answers (304) don't
// count against the hourly limit.
// Docs: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api

import { readPaStatus } from './pa.js'

const API = 'https://api.github.com'
const DAY = 24 * 60 * 60 * 1000

export function createGitHub(config, { fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map() // url -> { etag, data, link }

  // The answer with its Link header (pagination).
  async function request(path, owner) {
    const url = `${API}${path}`
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-desk'
    }
    const token = config.githubTokens[owner.toLowerCase()]
    if (token) headers.Authorization = `Bearer ${token}`
    const hit = cache.get(url)
    if (hit?.etag) headers['If-None-Match'] = hit.etag

    const res = await fetchImpl(url, { headers })
    if (res.status === 304 && hit) return hit
    if (!res.ok) throw new Error(`GitHub ${path} answered ${res.status}`)
    const answer = { etag: res.headers?.get?.('etag'), data: await res.json(), link: res.headers?.get?.('link') ?? null }
    cache.set(url, answer)
    return answer
  }

  const get = async (path, owner) => (await request(path, owner)).data

  // The newest items of a list GitHub gives oldest first: its last page,
  // found through the Link header.
  async function getNewest(path, owner) {
    const first = await request(path, owner)
    const last = first.link?.match(/<([^>]+)>;\s*rel="last"/)?.[1]
    return last?.startsWith(`${API}/`) ? get(last.slice(API.length), owner) : first.data
  }

  // Every item of a list, page by page through the Link header's "next",
  // at most `maxPages` pages, so a huge list can't keep the desk busy.
  async function getAll(path, owner, maxPages = 5) {
    const items = []
    let next = path
    for (let page = 0; next && page < maxPages; page++) {
      const answer = await request(next, owner)
      items.push(...answer.data)
      const url = answer.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
      next = url?.startsWith(`${API}/`) ? url.slice(API.length) : null
    }
    return items
  }

  return { get, getNewest, getAll }
}

// Who did something, as one of the feed's roles.
export function roleOf(login, config, { paCommit = false, review = false } = {}) {
  if (!login) return null
  if (login.toLowerCase() === config.assistantLogin.toLowerCase()) return review ? 'reviewer' : 'assistant'
  if (login.toLowerCase() === config.ownerLogin.toLowerCase()) return paCommit ? 'pa' : 'me'
  if (login.toLowerCase() === 'github-actions[bot]') return 'builder'
  return null // someone else: not shown
}

// Whether a login is the bot's or Sebastiaan's (the PA pushes as him): only
// their own words reach the public feed. Anyone can open an issue or a pull
// request on a public repo.
export const isTeam = (login, config) => sameLogin(login, config.assistantLogin) || sameLogin(login, config.ownerLogin)

// Who wrote a pull request. Work from the assistant comes from its fork; work
// from the PA is pushed as Sebastiaan, but its commits carry the PA's email.
// Both count only for a pull request the bot or Sebastiaan opened: anyone can
// open one from a branch of the bot's public fork, or with commits that carry
// the PA's email.
export function authorRole(pr, by, config, paShas) {
  const author = by ?? pr.author
  if (!isTeam(author, config)) return roleOf(author, config)
  if (pr.headOwner && pr.headOwner.toLowerCase() === config.assistantLogin.toLowerCase()) return 'assistant'
  if (pr.byPa || (pr.headSha && paShas.has(pr.headSha))) return roleOf(config.ownerLogin, config, { paCommit: true })
  return roleOf(author, config)
}

// What the public feed shows instead of a title someone else wrote.
export const FROM_OTHERS = { issue: 'an issue from someone else', pr: 'a pull request from someone else' }

const WHO = { me: 'Sebastiaan', pa: 'PA', assistant: 'assistant', reviewer: 'reviewer', builder: 'builder' }

// One GitHub event as an activity line. Returns null for events we don't show.
// `text` is the full line; `publicText` is what the public feed may show;
// `publicPlain` is that line without titles or branch names, for when those
// name a private repo.
// `prs` is what the pull-request list knows per number: the event feed itself
// leaves out titles and whether a PR was merged. `issueTitles` is the current
// title per issue number, from the issue list.
export function describeEvent(ev, repo, config, paShas, prs = new Map(), issueTitles = new Map()) {
  const p = ev.payload ?? {}
  const by = ev.actor?.login
  const hidden = (what) => `${what} · private repo`
  const show = (full, generic, publicFull = full, plain = publicFull) => ({
    text: full,
    publicText: repo.private ? hidden(generic) : publicFull,
    publicPlain: repo.private ? hidden(generic) : plain
  })
  let role
  let line

  switch (ev.type) {
    case 'PushEvent': {
      const isPa = paShas.has(p.head)
      role = roleOf(by, config, { paCommit: isPa })
      const n = p.size ?? p.commits?.length
      const branch = String(p.ref ?? '').replace('refs/heads/', '')
      const commits = n ? `${n} commit${n === 1 ? '' : 's'}` : 'commits'
      const full = `pushed ${commits} to ${repo.name}/${branch}`
      line = show(full, `pushed ${commits}`, full, `pushed ${commits} to ${repo.name}`)
      break
    }
    case 'PullRequestEvent': {
      const number = p.pull_request?.number ?? p.number
      const known = prs.get(number) ?? {}
      const pr = { ...known, ...p.pull_request }
      // The payload keeps the title from when the event happened; the list has
      // the current one, so a renamed title (e.g. one that named a private
      // repo) doesn't come back. For a PR the list lacks, only the owner's
      // line falls back to the payload's title. Someone else's title, also
      // of a PR Sebastiaan merged, is never public.
      const ref = `${repo.name}#${number}`
      const withTitle = (verb, title) => (title ? `${verb} ${ref} — ${title}` : `${verb} ${ref}`)
      const publicTitle = known.title && (isTeam(known.author, config) ? known.title : FROM_OTHERS.pr)
      const lineFor = (verb, generic) => show(withTitle(verb, known.title ?? pr.title), generic, withTitle(verb, publicTitle), withTitle(verb))
      if (p.action === 'opened') {
        role = authorRole(known, by, config, paShas)
        line = lineFor('opened', 'opened a PR')
      } else if (p.action === 'merged' || (p.action === 'closed' && (pr.merged || known.mergedAt))) {
        // Newer event payloads say 'merged'; older ones 'closed' plus a flag.
        role = roleOf(by, config)
        line = lineFor('merged', 'merged a PR')
      } else return null
      break
    }
    case 'PullRequestReviewEvent': {
      const pr = p.pull_request ?? {}
      const ref = `${repo.name}#${pr.number}`
      role = roleOf(by, config, { review: true })
      const state = String(p.review?.state ?? '').toLowerCase()
      if (state === 'approved') line = show(`approved ${ref}`, 'approved a PR')
      else if (state === 'changes_requested') line = show(`asked for changes on ${ref}`, 'asked for changes')
      else line = show(`reviewed ${ref}`, 'reviewed a PR')
      break
    }
    case 'IssuesEvent': {
      const issue = p.issue ?? {}
      const ref = `${repo.name}#${issue.number}`
      role = roleOf(by, config)
      if (p.action === 'opened') {
        // The payload keeps the title from when the issue was opened; a renamed
        // title may still name a private repo. The public line only shows the
        // list's current title; the owner's line may fall back to the payload's.
        // The one who opened it wrote the title.
        const current = issueTitles.get(issue.number)
        const withTitle = (title) => (title ? `created ${ref} — ${title}` : `created ${ref}`)
        const publicTitle = current && (isTeam(by, config) ? current : FROM_OTHERS.issue)
        line = show(withTitle(current ?? issue.title), 'created a task', withTitle(publicTitle), withTitle())
      } else if (p.action === 'closed') line = show(`closed ${ref}`, 'closed a task')
      else return null
      break
    }
    case 'IssueCommentEvent': {
      const ref = `${repo.name}#${p.issue?.number}`
      role = roleOf(by, config)
      line = show(`commented on ${ref}`, 'commented on a task')
      break
    }
    default:
      return null
  }
  if (!role) return null
  // `id` is GitHub's own for the event: it tells two lines of the same second apart.
  return { id: ev.id, at: ev.created_at, role, who: WHO[role], repo: repo.fullName, private: repo.private, ...line }
}

// Comments are read this far back: far enough for a hand-off, and the day
// boundary keeps the URL (and so its ETag) the same all day.
const COMMENT_DAYS = 30
// Compare and runbook links are only believed for the org's own repos: anyone
// can comment on a public repo, and the bot may quote what others wrote.
const COMPARE_OWNER = 'vanoorschot-dev'
const ANY_COMPARE_LINK = /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/compare\//
// https://github.com/<owner>/<repo>/compare/<base>...<head owner>:[<repo>:]<branch>
// The base has no ".." (git refuses it in a branch name), so "..." can only
// match one way: a long run of dots can't make the match slow.
const COMPARE_LINK = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/compare\/[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_/-]+)*\.\.\.([A-Za-z0-9_.-]+):(?:[A-Za-z0-9_.-]+:)?([A-Za-z0-9_./-]+)/
// Comment bodies are only searched this far; a hand-off comment is far shorter.
const BODY_SEARCHED = 10000
const searchable = (body) => String(body ?? '').slice(0, BODY_SEARCHED)
// GitHub's closing keywords, with "#12", "owner/name#12" or an issue URL.
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/|(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#)(\d+)/gi
// The review gate's own pattern (CLOSES in its script, copied as is): a
// keyword, whitespace, then a same-repo "#12". Its first match is the issue
// the gate reads; "Closes: #12" and "owner/name#12" don't match it.
const GATE_CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i

// "owner/name#12", lower case: how issues and pull requests are matched
// across repos.
export const itemKey = (fullName, number) => `${fullName.toLowerCase()}#${number}`

// The compare link in a bot comment, if it starts with the org's address,
// points to this repo and compares a branch of the bot (`botLogin`). A branch
// name can't end in a dot, so a full stop after the link is not part of it.
// A link the browser would rewrite (a "." or ".." segment, as in
// ".../compare/master...bot:b1/../../../stranger/evil") could lead anywhere,
// so it doesn't count: the link must be exactly what `new URL()` makes of it.
// The pattern allows no "%", so no encoded dots.
export function compareLinkIn(body, repo, botLogin) {
  const m = searchable(body).match(COMPARE_LINK)
  if (!m) return null
  const link = m[0].replace(/\.+$/, '')
  if (new URL(link).href !== link) return null
  const [, owner, name, headOwner, rawBranch] = m
  const sameRepo = owner.toLowerCase() === repo.owner.toLowerCase() && name.toLowerCase() === repo.name.toLowerCase()
  if (owner.toLowerCase() !== COMPARE_OWNER || !sameRepo || !sameLogin(headOwner, botLogin)) return null
  return { url: link, head: `${headOwner.toLowerCase()}:${rawBranch.replace(/\.+$/, '')}` }
}

// The first non-empty line of a text, trimmed.
const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''
// How much of one line of text the desk shows: the Secretary's question in
// the owner's row, and each message of the finished task's story.
const LINE_LENGTH = 160
const cutTo = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// The Secretary's hand-off: a comment whose first line is the READY TO MERGE
// line the review gate reads.
const isHandOff = (body) => firstLine(body).startsWith('READY TO MERGE:')
// The commit the reviewer checked: the full sha right after "READY TO
// MERGE:" (`READY TO MERGE: <sha> · reviewer APPROVE · …`); null when that
// word is no full sha.
const READY_SHA = /^READY TO MERGE:[ \t]+([0-9a-f]{40})(?![0-9A-Za-z])/
const reviewedShaIn = (body) => firstLine(body).match(READY_SHA)?.[1] ?? null

// In a hand-off, the link to open the pull request is the first non-empty
// line below the last line with these words (the text above it may quote them).
const OPEN_HERE = /open the pull request here/i
// A query as a URL encoder writes it (title=…&body=Closes+%2312): no spaces,
// quotes or angle brackets.
const PLAIN_QUERY = /^\?[A-Za-z0-9_.~%+=&-]*$/
// The query keys GitHub's compare page reads to fill in a new pull request
// that the hand-off may use. Any other (labels, assignees, a template) would
// set more than the title and description.
// Docs: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/using-query-parameters-to-create-a-pull-request
const OPEN_KEYS = new Set(['quick_pull', 'title', 'body'])

// Whether a query (empty, or from its "?") is plain and holds only
// OPEN_KEYS, each at most once.
function onlyOpenKeys(query) {
  if (query && !PLAIN_QUERY.test(query)) return false
  const keys = [...new URLSearchParams(query).keys()]
  return keys.every((k) => OPEN_KEYS.has(k)) && new Set(keys).size === keys.length
}

// Whether a query holds only OPEN_KEYS, each at most once, and its decoded
// body closes issue `number` of this repo first: as the review gate reads it
// (its own pattern), and as GitHub reads it (any closing reference).
function opensThisIssue(query, repo, number) {
  if (!onlyOpenKeys(query)) return false
  const body = new URLSearchParams(query).get('body') ?? ''
  if (Number(body.match(GATE_CLOSES)?.[1]) !== number) return false
  return closedBy(body, repo)[0] === itemKey(repo.fullName, number)
}

// The link the Secretary gave to open the pull request for issue `number`,
// exactly as she wrote it, with its query (title and description) and all.
// It counts only when its part before the "?" is a compare link that
// compareLinkIn accepts as a whole, and the rest is a plain query that only
// fills in the title and a description that closes this issue first.
// Anything else gives null: no button is better than a link the desk made up
// itself.
export function openLinkIn(body, repo, botLogin, number) {
  const lines = searchable(body).split('\n')
  const at = lines.findLastIndex((l) => OPEN_HERE.test(l))
  if (at < 0) return null
  const link = (lines.slice(at + 1).find((l) => l.trim()) ?? '').trim().replace(/^<(.*)>$/, '$1')
  const q = link.indexOf('?')
  const [path, query] = q < 0 ? [link, ''] : [link.slice(0, q), link.slice(q)]
  const compare = compareLinkIn(path, repo, botLogin)
  if (!compare || compare.url !== path || !opensThisIssue(query, repo, number)) return null
  if (new URL(link).href !== link) return null
  return { url: link, head: compare.head }
}

// The compare link of a hand-off on issue `number`: `{ url, head }`, with
// both null when the hand-off has a compare link but not a good one below
// "Open the pull request here"; null when it has none at all.
function handOffCompare(body, repo, botLogin, number) {
  if (!ANY_COMPARE_LINK.test(searchable(body))) return null
  return openLinkIn(body, repo, botLogin, number) ?? { url: null, head: null }
}

// A hand-off may list Sebastiaan's steps, in order: a line that is exactly
// "Your steps:", then lines "1. <action>: <link>", "2. …". The block ends at
// the first line that isn't the next number. The link is the last word of
// the line. The last such heading counts: the text above may quote it.
const STEPS_HEADING = 'Your steps:'
// Only the number is matched here; the rest is trimmed in code, so a long
// line of spaces can't make the search slow.
const STEP_LINE = /^(\d+)\.[ \t](.*)$/
// Where a step's link may point: the org's repos and Sebastiaan's own.
const stepOwners = (config) => [COMPARE_OWNER, config.ownerLogin]

// The steps of the hand-off on `issue` (`{ repo, number }`) as
// `[{ text, url }]`, or null without a block. A step's `url` is null when
// its link is missing or doesn't pass stepLink.
export function stepsIn(body, config, issue) {
  const lines = searchable(body).split('\n').map((l) => l.replace(/\r$/, ''))
  const at = lines.lastIndexOf(STEPS_HEADING)
  if (at < 0) return null
  const steps = []
  for (const line of lines.slice(at + 1)) {
    const m = line.match(STEP_LINE)
    if (!m || Number(m[1]) !== steps.length + 1) break
    steps.push(stepOf(m[2].trim(), config, issue))
  }
  return steps.length ? steps : null
}

// One step line without its number: the words before the link, as written
// (without the ":" before the link), and the link if it is a safe one.
function stepOf(rest, config, issue) {
  const last = rest.split(/\s+/).at(-1)
  const link = last.replace(/^<(.*)>$/, '$1')
  if (!link.startsWith('https://')) return { text: cutTo(rest, LINE_LENGTH), url: null }
  const words = rest.slice(0, rest.length - last.length).trim().replace(/:$/, '')
  return { text: cutTo(words || rest, LINE_LENGTH), url: stepLink(link, config, issue) }
}

// A step's link as a button, or null: only github.com under the org or
// Sebastiaan's account, as a browser would keep it (no "." or ".."
// segments, encoded or not), without a user name, password or port, and
// without a query. A compare page is the exception: it may fill in only the
// title and description, must compare a branch of the bot in one of the
// org's repos, and passes compareStepOk for the hand-off's `issue`.
export function stepLink(link, config, issue) {
  if (!URL.canParse(link)) return null
  const url = new URL(link)
  if (url.href !== link || url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return null
  // "/<owner>/…", or "/orgs/<org>/…" (the org's board)
  const [, first, second] = url.pathname.split('/')
  const owner = first === 'orgs' ? second : first
  if (!stepOwners(config).some((o) => sameLogin(owner, o))) return null
  const q = link.indexOf('?')
  if (!isCompare(url)) return q < 0 ? link : null
  const [path, query] = q < 0 ? [link, ''] : [link.slice(0, q), link.slice(q)]
  return compareOf(url, config)?.url === path && compareStepOk(url, query, issue) ? link : null
}

// What a compare step's description may close. In the hand-off's own repo:
// exactly as the open row's link, so it closes this issue first, for the
// gate and for GitHub. In another repo: nothing at all, by GitHub's reading
// or the gate's, so the new pull request can't close or be gated on an
// issue nobody named.
function compareStepOk(url, query, { repo, number }) {
  const [, owner, name] = url.pathname.split('/')
  if (`${owner}/${name}`.toLowerCase() === repo.fullName.toLowerCase()) return opensThisIssue(query, repo, number)
  if (!onlyOpenKeys(query)) return false
  const body = new URLSearchParams(query).get('body') ?? ''
  return closedBy(body, { fullName: `${owner}/${name}` }).length === 0 && !GATE_CLOSES.test(body)
}

// "/owner/name/compare/…": GitHub's page to open a pull request.
const isCompare = (url) => url.pathname.split('/')[3] === 'compare'
// compareLinkIn for the repo the link itself names.
function compareOf(url, config) {
  const [, owner, name] = url.pathname.split('/')
  return compareLinkIn(`${url.origin}${url.pathname}`, { owner, name }, config.assistantLogin)
}

// "owner/name/pull/12", also with a tab such as "/files" or an anchor.
const PULL_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/

// Whether GitHub shows a step as done: a pull request link once that pull
// request is merged; a compare link once an open or merged pull request
// exists for its branch. Any other step can't be checked, so it is never
// done here.
//
// `waitsFor` says why a step that isn't done can't be done now: a pull
// request closed without merging (there is nothing left to merge), or one in
// a repo with the review gate whose gate isn't green yet (read as for the
// merge row). The step is then held under the Secretary.
//
// A failed read counts as not done: the step stays the current one rather
// than the desk skipping it.
const NOT_DONE = { done: false, waitsFor: null }
async function stepState(gh, step, config) {
  const link = stepLinkOf(step)
  if (!link) return NOT_DONE
  const { kind, owner, name, url } = link
  try {
    if (kind === 'pull') return await pullStepState(gh, [owner, name, link.number], config)
    const { head } = compareOf(url, config)
    const found = await gh.get(`/repos/${owner}/${name}/pulls?head=${encodeURIComponent(head)}&state=all&per_page=100`, owner)
    return { done: found.some((pr) => pr.state === 'open' || pr.merged_at), waitsFor: null }
  } catch {
    return NOT_DONE
  }
}

// The kind of link a step has, for the steps the desk can check: 'pull' for a
// pull request link (with its number), 'compare' for a compare link, each
// with the owner and name of its repo. Null for a step without a link or with
// any other link. stepState and stepRepoOf share it, so they agree on which
// steps are checked and in which repo.
function stepLinkOf(step) {
  if (!step?.url) return null
  const url = new URL(step.url)
  const pull = url.pathname.match(PULL_PATH)
  if (pull) return { kind: 'pull', owner: pull[1], name: pull[2], number: pull[3], url }
  if (!isCompare(url)) return null
  const [, owner, name] = url.pathname.split('/')
  return { kind: 'compare', owner, name, url }
}

// "owner/name", lower case, of the repo whose pull request decides whether a
// step is done (stepState): the repo of a pull request or compare link. Null
// for a step without a link or with any other link.
export function stepRepoOf(step) {
  const link = stepLinkOf(step)
  return link ? `${link.owner}/${link.name}`.toLowerCase() : null
}

// stepState for a link to pull request `number` of `owner/name`.
async function pullStepState(gh, [owner, name, number], config) {
  const pr = await gh.get(`/repos/${owner}/${name}/pulls/${number}`, owner)
  if (pr.merged_at) return { done: true, waitsFor: null }
  if (pr.state === 'closed') return { done: false, waitsFor: 'closed without merging' }
  if (!gateRuns(`${owner}/${name}`, config)) return NOT_DONE
  const gate = await readGate(gh, `/repos/${owner}/${name}`, owner, pr.head?.sha)
  return { done: false, waitsFor: gate.state === 'success' ? null : `review-gate not green yet (${gate.reason || gate.state})` }
}

// A hand-off's second line (the first below READY TO MERGE) is
// "Merge here: <pull request>", as the doorbell reads it. A HobbyHub page
// change has "Look first: <link>" directly below it: the picture of the page
// to look at before merging that pull request. Spaces and tabs only around
// the link, nothing else on the line.
const MERGE_HERE_LINE = /^Merge here:[ \t]+(\S+)[ \t]*$/
const LOOK_FIRST_LINE = /^Look first:[ \t]+(\S+)[ \t]*$/
// "Merge here:" names a pull request of the org's repos: no tab, query or
// anchor. A looser read than the doorbell's own pattern for that line: here
// it only gives the key of the pull request whose step gets the picture.
const MERGE_HERE_LINK = /^https:\/\/github\.com\/vanoorschot-dev\/([A-Za-z0-9_.-]+)\/pull\/(\d+)$/
// The picture is an artifact of a run in HobbyHub, where the screenshot
// workflow runs. Only this exact form: digits only, so no query, anchor,
// "." or ".." segment, and nothing the browser would rewrite.
const LOOK_FIRST_LINK = /^https:\/\/github\.com\/vanoorschot-dev\/HobbyHub\/actions\/runs\/\d+\/artifacts\/\d+$/

// The pull request on a hand-off's "Merge here:" line, as an item key, and
// the index of the line above it (READY TO MERGE); null when the line is
// missing, not where it belongs, or not in its exact form.
function mergeHereIn(lines) {
  const ready = lines.findIndex((l) => l.trim())
  const mergeHere = ready < 0 ? null : lines[ready + 1]?.match(MERGE_HERE_LINE)?.[1].match(MERGE_HERE_LINK)
  return mergeHere ? { ready, pull: itemKey(`${COMPARE_OWNER}/${mergeHere[1]}`, mergeHere[2]) } : null
}

// A hand-off's lines, each without its "\r".
const linesOf = (body) => searchable(body).split('\n').map((l) => l.replace(/\r$/, ''))

// The "Look first" link of a hand-off and the pull request it is for:
// `{ pull, url }`, `pull` as an item key; null when either line is missing,
// not where it belongs, or not in its exact form.
export function lookFirstIn(body) {
  const lines = linesOf(body)
  const mergeHere = mergeHereIn(lines)
  const look = mergeHere ? lines[mergeHere.ready + 2]?.match(LOOK_FIRST_LINE)?.[1] : null
  if (!LOOK_FIRST_LINK.test(look ?? '')) return null
  return { pull: mergeHere.pull, url: look }
}

// The "Look first" link for a step: only for the step whose link is the
// pull request on the "Merge here:" line (also a tab of it), else null.
function lookFirstFor(body, step) {
  const look = lookFirstIn(body)
  const pull = step.url ? new URL(step.url).pathname.match(PULL_PATH) : null
  if (!look || !pull) return null
  return itemKey(`${pull[1]}/${pull[2]}`, pull[3]) === look.pull ? look.url : null
}

// The step of the hand-off on `issue` to show now: `{ count, current }`, with `current`
// the first step that isn't done (`{ number, text, url, waitsFor }`, and
// `lookFirst` when lookFirstFor gives a link), or null when GitHub shows
// every step done. Null without a block. Steps are checked in order and only
// up to the first one that isn't done. The "Look first" link never makes a
// step done or held: nobody can see whether he looked.
async function currentStep(gh, body, config, issue) {
  const steps = stepsIn(body, config, issue)
  if (!steps) return null
  for (const [i, step] of steps.entries()) {
    const { done, waitsFor } = await stepState(gh, step, config)
    if (done) continue
    const current = { number: i + 1, ...step, waitsFor }
    const lookFirst = lookFirstFor(body, step)
    return { count: steps.length, current: lookFirst ? { ...current, lookFirst } : current }
  }
  return { count: steps.length, current: null }
}

// "Install: <link>" on a line of its own: the runbook step for a change that
// must be installed on a VM. Spaces and tabs only, not \s: that would run
// across lines and make a long run of empty lines slow to search. A line may
// end in "\r\n".
const INSTALL_LINE = /^[ \t]*(?:\*\*)?Install:(?:\*\*)?[ \t]+<?(https:\/\/github\.com\/\S+?)>?[ \t\r]*$/im

// The branch a watched repo merges into: what Sebastiaan reviewed.
export const defaultBranch = (fullName, config) => config.defaultBranches[fullName.toLowerCase()] ?? 'master'

// The runbook step of an "Install:" line, only when it is a file on the
// default branch of one of the org's watched repos:
// https://github.com/<org>/<repo>/blob/<default branch>/<path>[#anchor].
// GitHub also shows a fork's commits, and other branches, under the org's
// address, so a sha or another branch could be text nobody reviewed, and
// Sebastiaan runs this step with sudo. Only as written: a "." or ".."
// segment, or a query, would make it another page.
export function runbookIn(body, config) {
  const link = searchable(body).match(INSTALL_LINE)?.[1]
  if (!link || !URL.canParse(link)) return null
  const url = new URL(link)
  if (url.href !== link || link.includes('?')) return null
  const [, owner, name, blob, branch, ...path] = url.pathname.split('/')
  const watched = config.repos.find((r) => r.toLowerCase() === `${owner}/${name}`.toLowerCase())
  const onDefault = watched && owner.toLowerCase() === COMPARE_OWNER && blob === 'blob' && branch === defaultBranch(watched, config)
  return onDefault && path.length && path.every(Boolean) ? link : null
}

// "owner:branch" of a pull request's head, the owner in lower case, as
// compareLinkIn gives it.
function headOf(pr) {
  const [headOwner, ...branch] = String(pr?.head?.label ?? '').split(':')
  return branch.length ? `${headOwner.toLowerCase()}:${branch.join(':')}` : null
}

// The issues a pull request body says it closes, as item keys.
export function closedBy(body, repo) {
  return [...String(body ?? '').matchAll(CLOSES)].map(([, urlOwner, urlName, refOwner, refName, number]) => {
    const owner = urlOwner ?? refOwner
    return itemKey(owner ? `${owner}/${urlName ?? refName}` : repo.fullName, number)
  })
}

const sameLogin = (login, who) => String(login ?? '').toLowerCase() === who.toLowerCase()
// The newest of some ISO times, or null.
export const newest = (times) => times.filter(Boolean).sort().at(-1) ?? null

// The comments of an issue or pull request from the last COMMENT_DAYS days.
function commentsPath(base, number, now) {
  const since = `${new Date(now - COMMENT_DAYS * DAY).toISOString().slice(0, 10)}T00:00:00Z`
  return `${base}/issues/${number}/comments?since=${encodeURIComponent(since)}&per_page=100`
}

// When a label was last set, from an item's events; null if not among them.
const labelTime = (events, label) => newest(events.filter((e) => e.event === 'labeled' && e.label?.name === label).map((e) => e.created_at))

// The commit status the review gate sets on a pull request's head commit,
// from its workflow: anyone with write access can set a status of that name,
// so only the workflow's own counts.
const GATE = 'review-gate'
const GATE_CREATOR = 'github-actions[bot]'
const FULL_SHA = /^[0-9a-f]{40}$/

// The review gate on a commit: `{ state, reason }`, with GitHub's states
// (`success`, `failure`, `pending`, `error`) and the status's description as
// the reason; `missing` when the gate set nothing, `unread` when GitHub
// didn't answer. Read from the list of statuses, newest first, because only
// that list says who set each one. Needs the repository permission Commit
// statuses: Read.
// Docs: https://docs.github.com/rest/commits/statuses#list-commit-statuses-for-a-reference
async function readGate(gh, base, owner, sha) {
  if (!FULL_SHA.test(sha ?? '')) return { state: 'missing', reason: 'head commit unknown' }
  try {
    const statuses = await gh.get(`${base}/commits/${sha}/statuses?per_page=100`, owner)
    const status = statuses.find((s) => s.context === GATE && sameLogin(s.creator?.login, GATE_CREATOR))
    return status ? { state: status.state, reason: status.description ?? '' } : { state: 'missing', reason: 'no review-gate status yet' }
  } catch (e) {
    return { state: 'unread', reason: `review-gate could not be read (${e.message})` }
  }
}

// "owner/name" of an issue's repo, from its API address; '' without one.
export const repoFromApiUrl = (apiUrl) => String(apiUrl ?? '').split('/repos/')[1] ?? ''

// The open issues that block an issue ("blocked by"), as
// `{ fullName, number }`. Needs the repository permission Issues: Read.
// Docs: https://docs.github.com/rest/issues/issue-dependencies#list-dependencies-an-issue-is-blocked-by
export async function openBlockers(gh, fullName, number) {
  const [owner] = fullName.split('/')
  const blockers = await gh.getAll(`/repos/${fullName}/issues/${number}/dependencies/blocked_by?per_page=100`, owner)
  return blockers.filter((b) => b.state !== 'closed').map((b) => ({ fullName: repoFromApiUrl(b.repository_url) || fullName, number: b.number }))
}

// openBlockers for a step of Sebastiaan's, or null when GitHub doesn't
// answer: the step is then held as unchecked, rather than shown as doable
// or the whole repo failing to load.
const blockersOrUnknown = (gh, fullName, number) => openBlockers(gh, fullName, number).catch(() => null)

// Whether the review gate runs in a repo. Elsewhere no status counts: a
// pull request there gets a Merge row only from its hand-off, when its head
// is the commit that was reviewed (src/waiting.js).
const gateRuns = (fullName, config) => config.gateRepos.some((r) => r.toLowerCase() === fullName.toLowerCase())

// What one open issue or pull request's conversation says: when the label
// was last set, the bot's newest comment (a question, or her hand-off with
// its compare link), when Sebastiaan last answered (a comment, or a review on
// a pull request), and for a team pull request the review gate.
//
// Events, comments and reviews come oldest first, so only their last page is
// read: it holds the newest ones. What isn't on it is unknown (null), not
// guessed from older pages: without a label time an item keeps waiting
// (since it was opened) and is never queued; without the bot's comment,
// Answer links to the item and there is no compare link.
async function readConversation(gh, base, owner, item, repo, config, now) {
  const [events, comments, reviews, gate] = await Promise.all([
    item.labelled ? gh.getNewest(`${base}/issues/${item.number}/events?per_page=100`, owner) : [],
    gh.getNewest(commentsPath(base, item.number, now), owner),
    item.kind === 'pr' ? gh.getNewest(`${base}/pulls/${item.number}/reviews?per_page=100`, owner) : [],
    item.kind === 'pr' && item.fromTeam && item.gated ? readGate(gh, base, owner, item.headSha) : null
  ])
  // Only her newest comment counts: once she asks something after a
  // hand-off, the hand-off and its link are no longer the next step.
  const botComment = comments.filter((c) => sameLogin(c.user?.login, config.assistantLogin)).at(-1)
  const handedOff = Boolean(botComment) && isHandOff(botComment.body)
  // A handed-off issue may still have to wait: for an open issue that blocks
  // it, or for the steps in the hand-off that are done.
  const [blockedBy, steps] = handedOff
    ? await Promise.all([item.kind === 'issue' ? blockersOrUnknown(gh, repo.fullName, item.number) : [], currentStep(gh, botComment.body, config, { repo, number: item.number })])
    : [[], null]
  return {
    ...item,
    labelAt: labelTime(events, config.waitingLabel),
    botCommentUrl: botComment?.html_url ?? null,
    botFirstLine: botComment ? cutTo(firstLine(botComment.body), LINE_LENGTH) : null,
    handedOff,
    compare: handedOff ? handOffCompare(botComment.body, repo, config.assistantLogin, item.number) : null,
    // For a pull request in a repo without the review gate: the commit the
    // hand-off was reviewed at, and its "Merge here:" pull request (an item
    // key), each null when the hand-off doesn't give it.
    reviewedSha: handedOff ? reviewedShaIn(botComment.body) : null,
    mergeHere: handedOff ? (mergeHereIn(linesOf(botComment.body))?.pull ?? null) : null,
    steps,
    blockedBy,
    gate,
    ownerAnsweredAt: newest([
      ...comments.filter((c) => sameLogin(c.user?.login, config.ownerLogin)).map((c) => c.created_at),
      ...reviews.filter((r) => sameLogin(r.user?.login, config.ownerLogin)).map((r) => r.submitted_at)
    ])
  }
}

// A pull request as a conversation item. `pr` is from the pull-request list
// (head and description); a labelled pull request older than that list only
// has its entry in the issues list, `issue`.
function pullItem(pr, issue, repo, config) {
  const from = pr ?? issue
  const head = headOf(pr)
  const author = from.user?.login
  // Only the bot's and Sebastiaan's pull requests are joined to an issue:
  // anyone can open one on a public repo that says "Closes #12", also from
  // a branch of the bot's public fork, so the author decides, not the head.
  const fromTeam = isTeam(author, config)
  return {
    kind: 'pr',
    number: from.number,
    title: from.title,
    url: from.html_url,
    createdAt: from.created_at,
    labelled: Boolean(issue),
    draft: Boolean(from.draft),
    head,
    headSha: pr?.head?.sha ?? null,
    closes: closedBy(pr?.body, repo),
    // Whether the review gate runs in its repo (GATE_REPOS).
    gated: gateRuns(repo.fullName, config),
    fromTeam,
    // The Secretary's work: a team pull request from a branch of the bot's
    // fork (on the private repos Sebastiaan opens it for her).
    bySecretary: fromTeam && Boolean(head?.startsWith(`${config.assistantLogin.toLowerCase()}:`))
  }
}

// A labelled item whose change is in: a closed issue (the merge closed it),
// or a merged pull request. The issues list says so in
// `pull_request.merged_at`; a pull request closed without a merge is not in.
const changeIsIn = (i) => i.state === 'closed' && (!i.pull_request || Boolean(i.pull_request.merged_at))

// Sebastiaan's install report starts with "Installed" (also in bold), as a
// word of its own: "Installed.", "Installed:" and "Installed on VM 102"
// count, "Installedx" doesn't, nor "Installed" further down the text.
const INSTALL_REPORT = /^\s*(?:\*\*)?Installed\b/
// Whether an item's comments hold Sebastiaan's install report from after the
// install label was set. Without a label time nothing counts: an old report
// may be for an earlier install of the same item.
const reportedSince = (comments, labelAt, config) =>
  Boolean(labelAt) && comments.some((c) => sameLogin(c.user?.login, config.ownerLogin) && INSTALL_REPORT.test(String(c.body ?? '')) && Date.parse(c.created_at) > Date.parse(labelAt))

// An install through the VM 100 updater, which installs only after
// Sebastiaan approves the exact version with his passkey. Everything here is
// fixed in the desk's code, never read from a hand-off or a repo: the one
// repo whose changes it installs, and the files a pull request may change
// for it (the updater's own file, a test of it, or an `.md` file that is no
// runbook: a runbook can carry a step by hand, so no file whose name starts
// with "runbook" and nothing in a folder whose name does).
export const UPDATER_REPO = 'vanoorschot-dev/assistant'
const UPDATER_FILE = 'projects/agent-factory/results/doorbell/secretary-doorbell'
const UPDATER_TEST = /^projects\/agent-factory\/results\/doorbell\/test_[^/]*\.py$/
const INSTALL_BY_UPDATER = 'Install by: updater'
const RUNBOOK_PART = /(^|\/)runbook/i
const updaterMayChange = (path) =>
  typeof path === 'string' && (path === UPDATER_FILE || UPDATER_TEST.test(path) || (path.endsWith('.md') && !RUNBOOK_PART.test(path)))

// Whether a hand-off says the updater installs it: the line directly below
// its "Install:" line (the one runbookIn reads) is exactly
// "Install by: updater".
export function installByUpdaterIn(body) {
  const lines = linesOf(body)
  const at = lines.findIndex((l) => INSTALL_LINE.test(l))
  return at >= 0 && lines[at + 1] === INSTALL_BY_UPDATER
}

// The number of an issue's pull request, from its hand-off: the one on the
// "Merge here:" line when that is in the same repo, or else the one merged
// from the branch of its compare link, when exactly one was. Null otherwise.
async function handOffPullNumber(gh, base, owner, repo, issueNumber, body, config) {
  const mergeHere = mergeHereIn(linesOf(body))
  if (mergeHere) {
    const [repoKey, number] = mergeHere.pull.split('#')
    return repoKey === repo.fullName.toLowerCase() ? Number(number) : null
  }
  const head = openLinkIn(body, repo, config.assistantLogin, issueNumber)?.head
  if (!head) return null
  const pulls = await gh.get(`${base}/pulls?head=${encodeURIComponent(head)}&state=all&per_page=100`, owner)
  const merged = pulls.filter((pr) => pr.merged_at)
  return merged.length === 1 ? merged[0].number : null
}

// The merged pull request of an install item, as GitHub's API gives it: the
// item itself when it is a pull request; for an issue the one its hand-off
// names (handOffPullNumber), which must say it closes the issue. Null when
// it isn't merged or has no merge commit.
async function mergedPullOf(gh, base, owner, repo, item, handOff, config) {
  const number = item.pull_request ? item.number : await handOffPullNumber(gh, base, owner, repo, item.number, handOff.body, config)
  if (!number) return null
  const pr = await gh.get(`${base}/pulls/${number}`, owner)
  if (!pr.merged_at || !FULL_SHA.test(pr.merge_commit_sha ?? '')) return null
  if (!item.pull_request && !closedBy(pr.body, repo).includes(itemKey(repo.fullName, item.number))) return null
  return pr
}

// Whether every file a pull request changed, and every file it renamed one
// from, is one the updater may install. The list comes page by page; one
// shorter than GitHub's own count (cut off after the pages read, or at
// GitHub's limit of 3000 files) is refused, as it can't show every file.
// Docs: https://docs.github.com/rest/pulls/pulls#list-pull-requests-files
async function onlyUpdaterFiles(gh, base, owner, pr) {
  const files = await gh.getAll(`${base}/pulls/${pr.number}/files?per_page=100`, owner)
  if (!Number.isInteger(pr.changed_files) || files.length !== pr.changed_files) return false
  return files.every((f) => updaterMayChange(f.filename) && (f.previous_filename == null || updaterMayChange(f.previous_filename)))
}

// `{ mergeCommit }` when an install item may go through the updater: it is
// in UPDATER_REPO, the bot's newest hand-off on it says "Install by:
// updater", its merged pull request is found, and that pull request changed
// only files the updater may install. Null otherwise, also when GitHub
// doesn't answer (logged): then it is installed by hand. Whether the
// updater has installed it is checked against the update state (the
// collector).
async function updaterInstall(gh, base, owner, repo, item, byBot, config, log) {
  if (repo.fullName.toLowerCase() !== UPDATER_REPO) return null
  const handOff = byBot.filter((c) => isHandOff(c.body)).at(-1)
  if (!handOff || !installByUpdaterIn(handOff.body)) return null
  try {
    const pr = await mergedPullOf(gh, base, owner, repo, item, handOff, config)
    return pr && (await onlyUpdaterFiles(gh, base, owner, pr)) ? { mergeCommit: pr.merge_commit_sha } : null
  } catch (e) {
    log.warn(`agent-desk: ${repo.name}#${item.number}: could not check the install through the updater, so by hand: ${e.message}`)
    return null
  }
}

// Whether `laterCommit` contains `commit`: GitHub's compare of
// `commit...laterCommit` says `ahead` or `identical`. `behind` and
// `diverged` don't, and neither does anything that isn't a full commit sha.
// Docs: https://docs.github.com/rest/commits/commits#compare-two-commits
export async function commitContains(gh, fullName, commit, laterCommit) {
  if (!FULL_SHA.test(commit ?? '') || !FULL_SHA.test(laterCommit ?? '')) return false
  const [owner] = fullName.split('/')
  const compared = await gh.get(`/repos/${fullName}/compare/${commit}...${laterCommit}?per_page=1`, owner)
  return compared.status === 'ahead' || compared.status === 'identical'
}

// The items with the install label whose change is in: the install on the VM
// comes after the merge, so an open one is not his step yet. The runbook step
// is the "Install:" line in the bot's newest comment that has one. An item
// leaves this list once Sebastiaan posted his report (reportedSince), or when
// the label is gone, at the next read. Like a hand-off, the report is only
// found among the comments read: the newest page of those from the last
// COMMENT_DAYS days; `handOffAt` is null when the hand-off is not among
// them. `updater` is set when the VM 100 updater may install it
// (updaterInstall).
async function readInstalls(gh, base, owner, repo, config, now, log) {
  const labelled = await gh.get(`${base}/issues?state=all&labels=${encodeURIComponent(config.installLabel)}&per_page=100`, owner)
  const items = await Promise.all(
    labelled.filter(changeIsIn).map(async (i) => {
      const [events, comments, blockedBy] = await Promise.all([
        gh.getNewest(`${base}/issues/${i.number}/events?per_page=100`, owner),
        gh.getNewest(commentsPath(base, i.number, now), owner),
        i.pull_request ? [] : blockersOrUnknown(gh, repo.fullName, i.number)
      ])
      const labelAt = labelTime(events, config.installLabel)
      if (reportedSince(comments, labelAt, config)) return null
      const byBot = comments.filter((c) => sameLogin(c.user?.login, config.assistantLogin))
      const withRunbook = byBot.filter((c) => runbookIn(c.body, config)).at(-1)
      const handOff = byBot.filter((c) => isHandOff(c.body)).at(-1)
      return {
        kind: i.pull_request ? 'pr' : 'issue',
        number: i.number,
        title: i.title,
        url: i.html_url,
        createdAt: i.created_at,
        // When the change got in: the merge, or the close of the issue.
        mergedAt: i.pull_request?.merged_at ?? i.closed_at ?? null,
        labelAt,
        runbook: withRunbook ? runbookIn(withRunbook.body, config) : null,
        handedOff: Boolean(handOff),
        // When the bot's newest hand-off among the comments read was posted.
        handOffAt: handOff?.created_at ?? null,
        blockedBy,
        updater: await updaterInstall(gh, base, owner, repo, i, byBot, config, log)
      }
    })
  )
  return items.filter(Boolean)
}

// The open items that may wait on Sebastiaan: every open issue or pull
// request with the label, and every open pull request of the bot or
// Sebastiaan (it may close a labelled issue, here or in another repo).
// Someone else's pull request without the label is never shown, so its
// conversation is not read. The issues in `skip` (the PA status) are left out.
async function readConversations(gh, base, owner, repo, openPulls, config, now, skip) {
  const all = await gh.get(`${base}/issues?state=open&labels=${encodeURIComponent(config.waitingLabel)}&per_page=100`, owner)
  const labelled = all.filter((i) => !skip.has(i.number))
  const pullByNumber = new Map(openPulls.map((pr) => [pr.number, pr]))
  const labelledItem = (i) =>
    i.pull_request
      ? pullItem(pullByNumber.get(i.number), i, repo, config)
      : { kind: 'issue', number: i.number, title: i.title, url: i.html_url, createdAt: i.created_at, labelled: true, draft: false, head: null, headSha: null, closes: [], gated: false, fromTeam: false, bySecretary: false }
  const items = [
    ...labelled.map(labelledItem),
    ...openPulls
      .filter((pr) => !labelled.some((i) => i.number === pr.number))
      .map((pr) => pullItem(pr, null, repo, config))
      .filter((pr) => pr.fromTeam)
  ]
  return Promise.all(items.map((item) => readConversation(gh, base, owner, item, repo, config, now)))
}

// readPaStatus of Sebastiaan's open issues, only in the PA status repo
// (setting PA_STATUS_REPO); null in any other repo.
async function readPaStatusIssues(gh, base, owner, fullName, config) {
  if (fullName.toLowerCase() !== config.paStatusRepo.toLowerCase()) return null
  const open = await gh.getAll(`${base}/issues?state=open&creator=${encodeURIComponent(config.ownerLogin)}&per_page=100`, owner)
  return readPaStatus(open, config)
}

// Everything about one repo the feed needs.
export async function readRepo(gh, fullName, config, now = Date.now(), log = console) {
  const [owner, name] = fullName.split('/')
  const since = new Date(now - 7 * DAY).toISOString()
  const base = `/repos/${owner}/${name}`

  const info = await gh.get(base, owner)
  const repo = { fullName, owner, name, private: Boolean(info.private) }

  const [events, pulls, issues, commits, paStatus] = await Promise.all([
    gh.get(`${base}/events?per_page=50`, owner),
    gh.get(`${base}/pulls?state=all&sort=updated&direction=desc&per_page=30`, owner),
    gh.get(`${base}/issues?state=all&since=${encodeURIComponent(since)}&per_page=50`, owner),
    gh.get(`${base}/commits?since=${encodeURIComponent(new Date(now - DAY).toISOString())}&per_page=50`, owner),
    readPaStatusIssues(gh, base, owner, fullName, config)
  ])
  // The PA status issues are the PA's tile, never a task, a row or a line.
  const paIssues = new Set(paStatus?.numbers ?? [])
  const runs = repo.private ? await gh.get(`${base}/actions/runs?per_page=5`, owner) : { workflow_runs: [] }

  // Commits written by the PA (the Claude app pushes as Sebastiaan, but with
  // its own author email).
  const paEmails = new Set(config.paEmails.map((e) => e.toLowerCase()))
  const isPaCommit = (c) => paEmails.has(String(c.commit?.author?.email ?? '').toLowerCase())
  const paCommits = commits.filter(isPaCommit)
  const paShas = new Set(paCommits.map((c) => c.sha))

  // What the pull-request list knows, per number. Open PRs opened as
  // Sebastiaan get one more look: are their commits the PA's?
  const prs = new Map()
  for (const pr of pulls) {
    const entry = { title: pr.title, mergedAt: pr.merged_at ?? null, headOwner: pr.head?.repo?.owner?.login ?? null, headSha: pr.head?.sha ?? null, author: pr.user?.login, byPa: false }
    if (pr.state === 'open' && pr.user?.login?.toLowerCase() === config.ownerLogin.toLowerCase() && entry.headOwner?.toLowerCase() !== config.assistantLogin.toLowerCase()) {
      try {
        const prCommits = await gh.get(`${base}/pulls/${pr.number}/commits?per_page=50`, owner)
        entry.byPa = prCommits.length > 0 && prCommits.every(isPaCommit)
      } catch {
        entry.byPa = false
      }
    }
    prs.set(pr.number, entry)
  }

  const realIssues = issues.filter((i) => !i.pull_request && !paIssues.has(i.number))
  const issueTitles = new Map(realIssues.map((i) => [i.number, i.title]))
  const activity = events
    .filter((ev) => !paIssues.has(ev.payload?.issue?.number))
    .map((ev) => describeEvent(ev, repo, config, paShas, prs, issueTitles))
    .filter(Boolean)

  const openPulls = pulls.filter((pr) => pr.state === 'open')

  // `fromTeam`: whether the bot or Sebastiaan wrote the title; `by` is who
  // works on it (the bot for their pull request from its fork).
  const task = (kind, item, by) => ({ kind, number: item.number, title: item.title, url: item.html_url, by, fromTeam: isTeam(item.user?.login, config), updatedAt: item.updated_at, draft: Boolean(item.draft) })
  const openTasks = [
    ...openPulls.map((pr) => task('pr', pr, authorRole(prs.get(pr.number), pr.user?.login, config, paShas) === 'assistant' ? config.assistantLogin : pr.user?.login)),
    ...realIssues.filter((i) => i.state === 'open').map((i) => task('issue', i, i.user?.login))
  ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const [conversations, installs] = await Promise.all([
    readConversations(gh, base, owner, repo, openPulls, config, now, paIssues),
    readInstalls(gh, base, owner, repo, config, now, log)
  ])

  const mergedPrs = pulls.filter((pr) => pr.merged_at && Date.parse(pr.merged_at) >= now - 7 * DAY)
  const closedIssues = realIssues.filter((i) => i.state === 'closed' && Date.parse(i.closed_at) >= now - 7 * DAY)

  const latestRun = runs.workflow_runs?.[0]
  return {
    repo,
    activity,
    openTasks,
    conversations,
    installs,
    mergedPrs7d: mergedPrs.length,
    closedIssues7d: closedIssues.length,
    // Newest first: the collector takes the newest the public may see as its story.
    recentMerged: mergedPrs.sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at)),
    paLastAt: paCommits[0]?.commit?.author?.date ?? null,
    paShas,
    paStatus,
    prs,
    builder: repo.private
      ? { running: runs.workflow_runs?.some((r) => r.status === 'in_progress' || r.status === 'queued') ?? false, lastRunAt: latestRun?.updated_at ?? null }
      : null
  }
}

// The conversation of one merged pull request: opened, reviews, comments, merged.
export async function readThread(gh, repo, pr, config, paShas) {
  const base = `/repos/${repo.owner}/${repo.name}`
  const [reviews, comments] = await Promise.all([
    gh.get(`${base}/pulls/${pr.number}/reviews?per_page=30`, repo.owner),
    gh.get(`${base}/issues/${pr.number}/comments?per_page=30`, repo.owner)
  ])

  const author = pr.user?.login
  const openedBy = authorRole({ headOwner: pr.head?.repo?.owner?.login, headSha: pr.head?.sha }, author, config, paShas)
  const mergedBy = pr.merged_by?.login ?? config.ownerLogin
  // `fromTeam`: whether the bot or Sebastiaan wrote the text; a message's
  // own text is public only then, as is the title.
  const messages = [
    { at: pr.created_at, role: openedBy, fromTeam: isTeam(author, config), text: cutTo(`Opened: ${pr.title}`, LINE_LENGTH), generic: 'Opens a pull request.' },
    ...reviews
      .filter((r) => r.submitted_at)
      .map((r) => {
        const state = String(r.state).toLowerCase()
        const generic = state === 'approved' ? 'Approves.' : state === 'changes_requested' ? 'Asks for changes.' : 'Reviews the change.'
        return { at: r.submitted_at, role: roleOf(r.user?.login, config, { review: true }), fromTeam: isTeam(r.user?.login, config), text: cutTo(firstLine(r.body) || generic, LINE_LENGTH), generic }
      }),
    ...comments.map((c) => ({ at: c.created_at, role: roleOf(c.user?.login, config), fromTeam: isTeam(c.user?.login, config), text: cutTo(firstLine(c.body), LINE_LENGTH), generic: 'Comments.' })),
    { at: pr.merged_at, role: roleOf(mergedBy, config), fromTeam: isTeam(mergedBy, config), text: 'Merged.', generic: 'Merges. Nothing ships without this step.' }
  ]
    .filter((m) => m.role && m.at)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(-8)

  return { repo, number: pr.number, title: pr.title, fromTeam: isTeam(author, config), url: pr.html_url, messages }
}
