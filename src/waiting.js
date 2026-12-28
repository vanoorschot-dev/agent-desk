// Sebastiaan's next steps, from what readRepo found (the open conversations
// and the items with the install label) and the board (readBoard).
//
// A line is something he can do now, without waiting for anything. Each line
// is one action, in this order:
//   merge    an open team pull request whose review gate is green; in a repo
//            without the gate, the Secretary's one a hand-off names whose
//            head commit is the one reviewed
//   open     the Secretary's hand-off has a compare link, and no pull request
//            is open for it yet
//   step     the hand-off lists his steps ("Your steps:"): the first one
//            GitHub doesn't show as done
//   answer   anything with the label whose newest bot comment is not a hand-off
//   install  an item with the install label whose change is in (readRepo
//            keeps only closed issues and merged pull requests without his
//            install report); those for
//            the same runbook file are one line for the newest of them; only
//            the oldest such line is his, the others are held
//   card     a labelled hand-off that got nothing else here, on no list: he
//            looks at the card, so a finished hand-off never goes unseen
//   drag     a Backlog card that nothing open blocks (readBoard picks them)
//
// - A merge, open, step, install or card line that has to wait is not his:
//   it is `held` under the Secretary, with why: an open issue blocks it, its
//   card is In progress, an earlier install comes first, (an install) there
//   is no hand-off yet, (a step) its pull request was closed without
//   merging or its review gate isn't green yet, or (a merge without the
//   gate) its head commit is not the one reviewed, or another labelled
//   issue it closes has a question or another hand-off. An answer is never
//   held: answering is what she waits for.
// - A hand-off whose pull request has no green gate is not his yet: the
//   Secretary's own pull requests in a repo with the gate and without a
//   green gate are her list, `fixing`, with the gate's reason.
// - His answer after the label takes a merge, open, step, answer or card
//   line off at once: the doorbell only removes the label at its next run.
//   It is queued for the Secretary then.
// - An issue and the pull request that closes it are one line.

import { itemKey, newest } from './github.js'

const ORDER = ['merge', 'open', 'step', 'answer', 'install', 'card', 'drag']

// The steps that make him "waiting": work that is stuck until he acts. A
// drag line is a suggestion from the Backlog, there nearly always, so it
// doesn't count.
const WAITING = new Set(['merge', 'open', 'step', 'answer', 'install', 'card'])
export const countsAsWaiting = (line) => WAITING.has(line.action)

// "name#12" of a blocker (`{ fullName, number }`) and of an item.
const blockerRef = ({ fullName, number }) => `${fullName.split('/').pop()}#${number}`
const itemRef = (item) => `${item.repo.name}#${item.number}`

// The open pull requests of an issue: those that say they close it, and the
// one from the branch of its compare link. Only the bot's and Sebastiaan's
// (`fromTeam`): a stranger's pull request that says "Closes #12" is not
// joined to the issue.
function pullsOf(issue, pulls) {
  return pulls.filter((p) => p.fromTeam && (p.closes.includes(issue.key) || (issue.compare?.head && p.repoKey === issue.repoKey && p.head === issue.compare.head)))
}

// The Secretary's open pull request (its branch on the bot's fork:
// `bySecretary`) in a repo without the review gate that a handed-off item is
// for. A pull request with the hand-off on itself is its own, unless that
// hand-off has a step still to do (then the desk can't tell). For an issue:
// the one on its "Merge here:" line when that one is open, or else one of
// pullsOf. Null when there is none.
function ungatedPullOf(handOff, pulls) {
  const mergeable = (p) => p.bySecretary && !p.gated
  if (handOff.kind === 'pr') return mergeable(handOff) && !handOff.steps?.current ? handOff : null
  const named = pulls.filter((p) => p.key === handOff.mergeHere)
  return (named.length ? named : pullsOf(handOff, pulls)).find(mergeable) ?? null
}

// Why another labelled item on the merge line (the pull request itself, or
// an issue it closes, which the merge closes too) keeps it from being merged
// now. Null when none does.
function otherItemWaits(handOff, items) {
  const others = items.filter((i) => i.labelled && i.key !== handOff.key)
  const asking = others.find((i) => !i.handedOff)
  if (asking) return `${itemRef(asking)} has a question first`
  const other = others.find((i) => i.reviewedSha !== handOff.reviewedSha)
  return other ? `${itemRef(other)} has another hand-off` : null
}

// The pull requests a handed-off item stands or falls with: for an issue its
// own (pullsOf) and the one on its "Merge here:" line; a pull request only
// with itself.
const handOffPulls = (handOff, pulls) => (handOff.kind === 'pr' ? [] : [...pullsOf(handOff, pulls), ...pulls.filter((p) => p.key === handOff.mergeHere)])

// Without the gate nothing else says this commit was handed off.
const NOT_REVIEWED = 'its head commit is not the one reviewed'

// Why a line for these items has to wait, or null when he can do it now.
// `blockedBy` null means GitHub didn't say what blocks it.
function waitsFor(members, inProgress) {
  if (members.some((m) => inProgress.has(m.key))) return 'the Secretary is still working on it (card In progress)'
  if (members.some((m) => m.blockedBy === null)) return 'could not read what blocks it on GitHub'
  const blockers = members.flatMap((m) => m.blockedBy ?? [])
  if (blockers.length) return `blocked by ${blockers.map(blockerRef).join(', ')}`
  return null
}

// One line, one queued answer when Sebastiaan answered after the label, or
// one held line when it has to wait.
function settle(line, members, inProgress) {
  const labelAt = newest(members.filter((m) => m.labelled).map((m) => m.labelAt))
  const answeredBy = members.filter((m) => m.ownerAnsweredAt).sort((a, b) => Date.parse(b.ownerAnsweredAt) - Date.parse(a.ownerAnsweredAt))[0]
  if (labelAt && answeredBy && Date.parse(answeredBy.ownerAnsweredAt) > Date.parse(labelAt)) {
    return { queued: { repo: answeredBy.repo, number: answeredBy.number, at: answeredBy.ownerAnsweredAt } }
  }
  // How long it has really been waiting: since the label was set, and for a
  // pull request to merge not before it was opened. Without a label time
  // (not found in its events), since the item was opened.
  const opened = line.action === 'merge' ? line.item.createdAt : null
  const at = newest([labelAt, opened]) ?? line.item.createdAt
  const reason = line.action === 'answer' ? null : (waitsFor(members, inProgress) ?? line.step?.waitsFor ?? line.waitsFor ?? null)
  return reason ? { held: { ...line, at, reason } } : { line: { ...line, at } }
}

// What a labelled item without a merge line asks of him, or null when it is
// handed off and has no compare link or an open pull request (its gate, or
// else unseenHandOffs, decides then).
function labelledAction(item, pulls) {
  if (!item.handedOff) return 'answer'
  if (item.kind === 'issue' && item.compare && !pullsOf(item, pulls).length) return 'open'
  return null
}

// The install items as lines, oldest change first: items whose runbook link
// is the same file (anchors aside) are one line, for the newest merged one,
// naming the others in `also`. A line goes through the VM 100 updater (`by`)
// only when all its items do (their `updaterWait`, from buildFeed);
// otherwise by hand. `putBack`: the updater put one of them back.
function installLines(installs) {
  const byChange = (a, b) => Date.parse(a.mergedAt ?? a.createdAt) - Date.parse(b.mergedAt ?? b.createdAt)
  const groups = new Map()
  for (const item of [...installs].sort(byChange)) {
    const file = item.runbook?.split('#')[0] ?? item.key
    groups.set(file, [...(groups.get(file) ?? []), item])
  }
  return [...groups.values()]
    .map((members) => {
      const item = members.at(-1)
      const by = members.every((m) => m.updaterWait) ? 'updater' : 'hand'
      const putBack = by === 'updater' && members.some((m) => m.updaterWait === 'put_back')
      return { action: 'install', item, also: members.slice(0, -1).reverse(), members, by, putBack, closes: [], at: item.labelAt ?? item.createdAt }
    })
    .sort((a, b) => byChange(a.members[0], b.members[0]))
}

// Only the oldest install is his: the others wait for it. It has to wait
// itself as any line does, and also while one of its items has no hand-off.
function settleInstalls(installs, inProgress) {
  const lines = installLines(installs)
  const first = lines[0] && [lines[0].item, ...lines[0].also].map(itemRef).join(' and ')
  return lines.map(({ members, ...line }, i) => {
    const reason =
      i > 0
        ? `waits for ${first} to be installed first`
        : (waitsFor(members, inProgress) ?? (members.some((m) => !m.handedOff) ? 'no hand-off yet' : null))
    return reason ? { held: { ...line, reason } } : { line }
  })
}

// By action, then longest waiting first; drag keeps the board's order.
function byStep(a, b) {
  const rank = ORDER.indexOf(a.action) - ORDER.indexOf(b.action)
  if (rank || a.action === 'drag') return rank
  return Date.parse(a.at) - Date.parse(b.at)
}

const oldestFirst = (a, b) => Date.parse(a.at) - Date.parse(b.at)

// The item keys a settled result is about: a queued answer's item, or every
// item on a line or held line.
function keysOf(result) {
  if (result.queued) return [itemKey(result.queued.repo.fullName, result.queued.number)]
  const line = result.line ?? result.held
  return [line.item, line.handOff, ...line.closes, ...(line.also ?? [])].filter(Boolean).map((i) => i.key)
}

// The labelled, handed-off items that nothing settled is about, and whose
// pull requests (handOffPulls) aren't on it nor on the Secretary's list:
// the desk can't tell what is his step.
function unseenHandOffs(handOffs, pulls, settled, fixing) {
  const seen = new Set([...settled.flatMap(keysOf), ...fixing.map((f) => f.item.key)])
  return handOffs.filter((h) => ![h, ...handOffPulls(h, pulls)].some((m) => seen.has(m.key)))
}

// `board` is readBoard's `{ cards, inProgress }`, or null when there is none
// or it could not be read: then no card is known to be In progress.
export function nextSteps(repos, board = null) {
  const inProgress = new Set(board?.inProgress ?? [])
  const withRepo = (r, c) => ({ ...c, repo: r.repo, repoKey: r.repo.fullName.toLowerCase(), key: itemKey(r.repo.fullName, c.number) })
  const items = repos.flatMap((r) => (r.conversations ?? []).map((c) => withRepo(r, c)))
  const pulls = items.filter((c) => c.kind === 'pr')
  const labelledIssues = items.filter((c) => c.labelled && c.kind === 'issue')
  const results = []
  const done = new Set()

  // A hand-off with his steps: its current step is the issue's line, also
  // for the pull requests that close it. When GitHub shows every step done,
  // the issue goes on as without steps (a merge once its gate is green).
  for (const issue of labelledIssues.filter((i) => i.handedOff && i.steps?.current)) {
    const members = [issue, ...pullsOf(issue, pulls)]
    for (const m of members) done.add(m.key)
    results.push(settle({ action: 'step', item: issue, step: issue.steps.current, steps: issue.steps.count, closes: [] }, members, inProgress))
  }

  // Pull requests with a green gate, drafts too (he marks them ready, then
  // merges). The labelled issues they close go on the same line.
  for (const pr of pulls.filter((p) => p.fromTeam && p.gate?.state === 'success' && !done.has(p.key))) {
    const issues = labelledIssues.filter((i) => pullsOf(i, [pr]).length)
    for (const m of [pr, ...issues]) done.add(m.key)
    results.push(settle({ action: 'merge', item: pr, closes: issues }, [pr, ...issues], inProgress))
  }

  // A hand-off for a pull request in a repo without the gate: a merge once
  // its head is the commit the hand-off was reviewed at, else held. The
  // item with the hand-off (`handOff`, an issue or the pull request itself)
  // holds the verdicts and goes on the line.
  const handOffs = items.filter((c) => c.labelled && c.handedOff)
  // A pull request's own hand-off first: it is about that very commit.
  const pullsFirst = [...handOffs].sort((a, b) => (b.kind === 'pr') - (a.kind === 'pr'))
  for (const handOff of pullsFirst.filter((h) => !done.has(h.key))) {
    const pr = ungatedPullOf(handOff, pulls)
    if (!pr || done.has(pr.key)) continue
    const issues = labelledIssues.filter((i) => pullsOf(i, [pr]).length)
    // By key, so a pull request with its own hand-off is there once. A
    // labelled item with a question keeps its own answer line.
    const members = [...new Map([pr, handOff, ...issues].filter((m) => !m.labelled || m.handedOff).map((m) => [m.key, m])).values()]
    for (const m of members) done.add(m.key)
    const reviewed = Boolean(handOff.reviewedSha) && pr.headSha === handOff.reviewedSha
    const waits = otherItemWaits(handOff, [pr, ...issues]) ?? (reviewed ? null : NOT_REVIEWED)
    results.push(settle({ action: 'merge', item: pr, handOff, closes: issues, waitsFor: waits }, members, inProgress))
  }

  for (const item of items.filter((c) => c.labelled && !done.has(c.key))) {
    const action = labelledAction(item, pulls)
    if (action) results.push(settle({ action, item, closes: [] }, [item], inProgress))
  }

  const installs = repos.flatMap((r) => (r.installs ?? []).map((i) => withRepo(r, i)))
  const settled = [...results, ...settleInstalls(installs, inProgress)]
  // The Secretary's pull requests in a repo with the gate and without a
  // green one, oldest first. Without the gate its reason never applies.
  const fixing = pulls
    .filter((p) => p.bySecretary && p.gated && p.gate?.state !== 'success')
    .map((p) => ({ item: p, reason: p.gate?.reason || 'no review-gate status yet' }))
    .sort((a, b) => Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt))
  for (const item of unseenHandOffs(handOffs, pulls, settled, fixing)) settled.push(settle({ action: 'card', item, closes: [] }, [item], inProgress))
  const lines = [...settled.filter((r) => r.line).map((r) => r.line), ...(board?.cards ?? []).map((item) => ({ action: 'drag', item, closes: [], at: item.at }))]

  return {
    lines: lines.sort(byStep),
    queued: settled.filter((r) => r.queued).map((r) => r.queued).sort(oldestFirst),
    fixing,
    // What would be his but has to wait, oldest first.
    held: settled.filter((r) => r.held).map((r) => r.held).sort(oldestFirst)
  }
}
