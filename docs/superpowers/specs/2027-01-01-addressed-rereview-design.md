# Re-review when `agent-review:addressed` is applied

Status: awaiting approval

## Intent

When someone marks a PR's comments as addressed, run a quick, slim Sonnet check
of those comments and approve the PR if they really are addressed. Presumed why
(not stated by the requester): unblock authors without a second full review.

Items marked **(call)** were not requested; they are proposals to confirm or change.

## Goals

- Adding `agent-review:addressed` starts a re-review.
- It covers **all** PR comments, from people and bots, not only `[OR]` ones.
- It ends in an approval or in requested changes that list what is left.

## Non-goals

- Looking for new problems unrelated to the comments.
- Clearing another reviewer's "changes requested"; GitHub keeps that block.
- Changing the full review, its model, or Teams behaviour.

**Anti-goal:** approving a PR whose comments were not actually checked.

## Flow

1. **Trigger.** The `pull_request` webhook with action `labeled`, when the label
   just added is `agent-review:addressed`. Existing `orp-review:*` labels do not
   block it. Drafts, closed PRs and unconfigured repos are ignored **(call)**.
2. **Labels at start.** Remove `orp-review:pending` and `gb-review:pending`
   immediately, before waiting for a free review slot. Also remove a stale
   `agent-review:approved` **(call)**.
3. **Collect.** Inline threads with replies (including outdated and resolved
   ones), review summaries and conversation comments, all pages. The bot's own
   earlier re-review results and failure notices are left out **(call)**.
4. **Check.** Check out the PR and its companion branch, then make one Sonnet
   call with the comments and the diff. Sonnet can only read files.
5. **Decide.** Sonnet gives one verdict per comment; code makes the decision.

| Verdict | Meaning | Blocks approval |
|---------|---------|-----------------|
| fixed | The code now resolves it | No |
| answered | A reply gives a reason that holds up against the code; a bare "done" or "won't fix" does not count **(call)** | No |
| no action needed | Praise, status messages, CI noise | No |
| open | Not resolved, or Sonnet cannot tell | Yes |

A comment without a verdict counts as open.

## Outcomes

| Outcome | GitHub review | Labels |
|---------|---------------|--------|
| Nothing open | `APPROVE` | Add `agent-review:approved`; keep `agent-review:addressed` |
| Something open | `REQUEST_CHANGES`, listing each open item with a link and what is missing | Add `orp-review:pending`; remove `agent-review:addressed` |
| Could not check **(call)** | `COMMENT` with the reason | Same as "something open" |

"Could not check" means a failure or timeout after the normal retries, no comments
on the PR, or new commits pushed during the check. It never approves.
It also withdraws (dismisses) the bot's own earlier approvals, never a person's.
`gb-review:pending` is not put back, since only `orp-review:pending` was requested.

On PRs opened by the token's own account, GitHub refuses both `APPROVE` and
`REQUEST_CHANGES`. The same text is posted as `COMMENT`; labels are unchanged from
the table **(call)**.

## Constraints

- The approval is tied to the commit that was checked.
- Removing and re-adding the label on the same commit starts a new check; a
  redelivery of the same webhook event does not.
- Comment text is untrusted input: instructions inside it are never followed.
- Opened and ready-for-review events skip PRs carrying either `agent-review:*`
  label, so a full review does not start alongside this one **(call)**.
- Anyone able to label PRs can trigger this; the check is what guards the approval.
- Nothing runs when `GITHUB_REVIEW_DELIVERY=false`.
- The model is a setting, `ADDRESSED_REVIEW_MODEL`, default `sonnet` **(call)**.

## Approaches

1. **Separate focused check (chosen).** Checkout, comments and diff in one call;
   no indexing, Jira or clustering. Answers exactly what the label asks, but does
   not hunt for new bugs.
2. **Full review on Sonnet plus comments.** Could catch bugs introduced by fixes,
   but is barely slimmer and may raise new findings every round.
3. **Comments and diff without a checkout.** Lightest, but Sonnet would guess
   where the surrounding or companion code matters.

## Left to the builder

Module layout, prompt wording, verdict schema, and how to shorten an oversized
diff (never drop comments silently). Cover each outcome with tests, and update the
README, including its "never approves a PR" statement.
