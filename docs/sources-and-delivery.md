# Work sources, request delivery and continuous mode

Status: implemented (work sources, request delivery, feedback rounds, and `/makina-watch` are active; see `README.md` for current shipped behavior).

## Goal

Today a person writes an objective in the chat, makina plans it into plan
records, the person approves them, a run implements them, and the run lands
the plan on the local base branch. Three things are added:

1. **Work sources.** The work can come from GitHub issues, GitLab issues,
   Azure Boards work items or Jira tickets instead of the chat. makina reads
   an item as it is written and never plans it: the item is one plan and each
   of its open sub-items one task of it.
2. **Request delivery.** A finished plan can be delivered as a GitHub pull
   request, a GitLab merge request or an Azure Repos pull request (a *request*
   below) instead of a local
   landing. Makina opens the request, answers its review, and lands the plan
   when the request merges.
3. **Continuous mode.** `/makina-watch` keeps working until it is stopped: it
   implements the plans that exist, takes new work from the source as it
   appears, and follows every open request to its merge.

Makina talks to GitHub, GitLab, Azure DevOps and Jira itself, over their REST APIs. It needs
no MCP server, no `gh` or `glab`, and no extra process.

## The decisions that shape everything else

**Plan records stay in the repository.** A tracker item is the work itself, not
a plan record. Makina reads it, the host writes it into a plan record, and a
run executes that record. The engine's safety rests on plan
records pinned to an exact commit (approval of one reviewed commit, record
integrity against the approved revision, `merged_as`, completion in two
records that must agree). A tracker is mutable and has no commits, so storing
the plan there would remove what those checks compare against. The tracker
therefore supplies the work and receives the status; the repository keeps
the contract.

**One item is in flight at a time when requests are used.** A run pins the
base commit it started from and refuses to resume or land once the base has
moved. A merged request moves the base. Two requests open at once would
therefore strand each other's runs. Continuous mode works the queue strictly in
order: read, approve, implement, deliver, wait for the merge, then the next
item. Local delivery has no wait, so it is limited only by the run itself.
Lifting this needs a run that can re-anchor on a moved base without a repair,
which is its own project.

**The local base branch follows the remote one.** With request delivery the
shared base only changes on the forge. Makina never pushes to the base branch.
The plan's approval commit still lands on the local base (admission requires
plan records at the base checkout's `HEAD`), so the local base runs ahead of
the remote by host-made commits until the request merges. When it merges,
makina fetches the remote base and fast-forwards the local base to it. A
squash or rebase merge makes that impossible, because the approval commit is
then not an ancestor of the remote base. In that case makina moves the local
base to the remote base only after proving that every commit it would leave
behind is an ancestor of the merged request's head, so nothing that was not
merged is dropped. If it cannot prove that, it changes nothing and says why.

**Approval by code is an explicit choice.** Work that arrives from a tracker
has no person at a dialog. `source.approve` must be set, with no default:
`manual` stops each item, once it is read, at "awaiting approval" until a
person runs `/makina-approve`; `automatic` approves the item's own planning
branch in code, which the host validated and no model reviewed, so work starts
with no approval. With request delivery, `automatic` still leaves a human gate,
the request itself. With local delivery it leaves none, and the settings
reference says so.

**Tracker text is untrusted.** An issue body, an issue comment or a review
comment becomes instructions to a model that can edit code. Makina takes an
item only when the configured gate admits it (a label only people with triage
rights can set, or a JQL filter), reads the comments of an issue only from the
repository's own people, and acts on review feedback only from people with
write access to the repository. The text reaches roles framed as data. The existing
defenses still apply after that: the sandbox, the independent reviewer, the
gates, and the person who merges.

**Tokens never touch disk or a model.** Settings name where a token is kept,
never the token: an environment variable (`token_env`), the system keychain
(`token_source = "keychain"`, stored with `makina auth login` or by the
`/makina-init` check, which asks for it in the operating system's own
hidden-input prompt and never in a host dialog or the chat), or, for GitHub, the
login of the `gh` command line (`token_source = "gh"`). The value is read when a
request is sent, is never written to a checkpoint, record, log or error text,
and the named variables are removed from every role's and gate's environment.

## Settings

All of this is file-only in `.makina/factory.toml`, like `[caps]`. Unknown keys
in these tables are refused.

```toml
[github]
token_env = "GITHUB_TOKEN"            # required when GitHub is used, unless token_source is set
# token_source = "gh"                 # instead of token_env: the gh login; or "keychain" (see makina auth login)
api_url = "https://api.github.com"    # default; GitHub Enterprise Server: https://host/api/v3
api_version = "2026-03-10"            # default for api.github.com; "2022-11-28" for any other address
repository = "owner/name"             # default: read from the remote's URL

[gitlab]
token_env = "GITLAB_TOKEN"            # or token_source = "keychain" instead
api_url = "https://gitlab.com/api/v4" # default; a GitLab you host: https://host/api/v4
project = "group/subgroup/name"       # default: read from the remote's URL

[azure]
token_env = "AZURE_DEVOPS_TOKEN"      # a personal access token; required when Azure DevOps is used, or token_source = "keychain" instead
api_url = "https://dev.azure.com/contoso"  # default: read from a dev.azure.com or visualstudio.com remote; a server: https://host/tfs/collection
project = "Web"                       # default: read from the remote's URL
repository = "site"                   # default: read from the remote's URL
reviewers = ["ada@example.com"]       # default: none; whose pull request comments are review feedback

[jira]
site = "https://example.atlassian.net" # Data Center: its own address, with its context path if any
deployment = "cloud"                  # "cloud", or "datacenter" for a Jira you host
email_env = "JIRA_EMAIL"              # cloud only
token_env = "JIRA_API_TOKEN"          # datacenter: a personal access token; or token_source = "keychain" instead

[source]
kind = "github"                       # "plans" (default), "github", "gitlab", "azure" or "jira"
approve = "manual"                    # required unless kind is "plans": "manual" or "automatic"
labels = ["makina"]                   # github, gitlab, azure (tags): open items that carry every label are taken (the default)
assignee = "octocat"                  # github, gitlab, azure (a sign-in name), optional: only items assigned to this account
milestone = "1.0"                     # github, gitlab, azure (an iteration path), optional: only items in this milestone
title = "billing"                     # github, gitlab, azure, optional: only items whose title contains this; plans: a plan filter
jql = "project = ABC AND labels = makina AND statusCategory = \"To Do\""   # jira
started = "In Progress"               # jira (a transition), azure (a state), optional: applied when work starts
done = "Done"                         # jira (a transition), azure (a state), optional: applied when the work is merged or landed

[delivery]
kind = "pull_request"                 # "local" (default) or "pull_request"
forge = "github"                      # "github", "gitlab" or "azure"; default: read from a github.com, gitlab.com, dev.azure.com or visualstudio.com remote
remote = "origin"                     # default
draft = false                         # default

[watch]
poll_seconds = 60                     # default; 15 to 3600
```

An `api_url` or `site` must be `https`, except for a loopback host, so a token
is never sent in clear text over a network.

**Servers a company hosts.** A GitHub Enterprise Server, a self-managed GitLab
and a Jira Data Center are reached through the same adapters, at the address
the settings name:

- A GitHub request names the REST API version it asks for, and a server asked
  for one it does not serve refuses the request with `400`. An Enterprise
  Server serves `2022-11-28` and lags github.com, which serves `2026-03-10`
  too. So the default is by address (`defaultGithubApiVersion`,
  `packages/core/src/githubApi.ts`): the newer version of
  `https://api.github.com`, the older one of every other address.
  `github.api_version` takes either, and no other, because the reply guards
  are written against these two. The newer version only leaves fields out
  (`merge_commit_sha` among them), and nothing depends on a field it removed.
- Jira Data Center signs in with a personal access token as a bearer
  credential and is searched by offset; a site's context path stays in every
  request and in every item's link.
- The forge of a remote is read from its host only for github.com, gitlab.com,
  dev.azure.com and `<organization>.visualstudio.com`; any other host needs
  `delivery.forge`. An Azure DevOps Server's collection cannot be told from its
  remote, so `azure.api_url`, `azure.project` and `azure.repository` are set. A source's and a delivery's
  repository is read from the remote only when the remote is on the host `api_url` serves:
  for GitLab the host of `api_url`; for GitHub that host too, or, when the API
  is served at the root of an `api.` host (`https://api.github.com`,
  `https://api.<name>.ghe.com`), that host without its leading `api.`.
- A certificate that no authority the process trusts has signed fails the
  request at once with the kind `certificate`. It is not retried, and the
  failure names `NODE_EXTRA_CA_CERTS`, the variable the runtime reads further
  authorities from when the host starts: by default the runtime trusts the
  authorities it ships with and does not read the operating system's. No
  setting turns certificate checks off. The runtime also reads `HTTPS_PROXY`
  and `NO_PROXY`.

**Selection.** A GitHub or GitLab source takes the open issues that meet every
condition set: each of `labels`, the `assignee`, the `milestone` and the
`title` text. One rule serves both services
(`packages/core/src/sourceFilter.ts`): the service is asked for what its
listing can filter, and every issue it returns is checked against the whole
filter again in code, so a service that filters less than it was asked never
widens what makina takes. A label, an assignee and a milestone are set by
people the repository trusts with that; a title is chosen by whoever opens the
issue. So an empty `labels` is accepted only beside an `assignee` or a
`milestone`, and a title alone never selects: it only narrows. The former
`source.label` is refused with a message that names `labels`.

With the `plans` source, `source.title` is a plan filter: auto mode and the
watch start or resume only the plans whose title or slug contains the text,
case ignored. `/makina-implement <plan>`, a plugin load's resume and a run
already under way are not filtered, and a mode that the filter leaves with
nothing to start says how many unfinished plans it leaves out. One phrase names
the selection in force wherever it is shown
(`packages/core/src/sourceSelection.ts`): the watch's start line, its status
and the intake notices.

## Built-in clients

One bounded HTTP client serves all three services
(`packages/core/src/httpClient.ts`):

- Every request has a deadline, every response a size cap, every listing a
  page cap. Each is a named constant.
- `429`, `502`, `503` and `504` and network faults are retried a bounded number
  of times with a doubling delay; a `Retry-After` is honored up to a cap.
- Redirects are refused, so a token is never replayed to another host. For
  the same reason a listing's next page is followed only at the origin its
  first page was asked at; a refusal names both origins, since a server
  reached at another address than the one it names itself answers this way.
- A failure is an `HttpRequestError` that names the service, the method, the
  path and the status, with a bounded excerpt of the service's own message.
  It never holds a header, a query string or a token.
- It uses the runtime's own `fetch`. The base URL is a setting, so tests run
  against a loopback server and never leave the machine.
- A request that may already have changed something (`POST`, `PATCH`) is
  retried only when the failure proves the service did not act.

Two ports sit on top of it.

`Forge` (`packages/core/src/forge.ts`), implemented for GitHub, GitLab and Azure DevOps:

| Operation | Use |
| --- | --- |
| `findRequest(branch)` | The open request for a head branch, so opening is idempotent |
| `openRequest(...)` | Open a request from a pushed branch against the base |
| `readRequest(number)` | Open, merged or closed; the head commit; the merge commit, where the service names one |
| `feedback(number, { after, own })` | Review feedback from trusted people after a cursor, without the notes makina posted itself |
| `comment(number, text)` | One comment on the request, the text alone; answers the id of the note it became |
| `headRef(number)` | The ref the forge keeps for the request's head (Azure DevOps keeps none, so it refuses) |

`WorkSource` (`packages/core/src/workSource.ts`), implemented for GitHub issues,
GitLab issues, Azure Boards work items and Jira:

| Operation | Use |
| --- | --- |
| `items()` | The admitted open items, oldest first |
| `read(item, own)` | The item read whole when it is taken: the comments on it and on each open sub-item, and which open sub-item waits for which. `own` holds the ids of the comments makina posted, which are never read back as a person's. Only the GitHub source has it; an item of another source is read as listed |
| `comment(item, text)` | One comment on the item; answers the id of the comment it became, where the tracker gives one |
| `mark(item, state)` | `started` or `done`: a transition or a close, where the service has one |

The `plans` source has no adapter: its work is the plan records themselves.

## Request delivery

### What changes in a run

Nothing changes until the final plan gates pass and the completion record is
committed on the plan branch. Then, with `delivery.kind = "pull_request"`,
`deliverCompletedPlan` replaces `landCompletedPlan`:

1. Read the request the run already records, when it records one
   (`recordedRequest`, `packages/core/src/deliveryRequest.ts`), before any
   fetch or push. A merged request ends the delivery there, so a branch the
   forge removed with its request is never pushed again; so does one that was
   closed without anyone being told (see "Following the request").
2. Push the accepted head to the remote as the plan branch. The push names the
   remote's URL, and Git is given no configured remote to match that URL to
   (Git 2.56 would otherwise move the remote's tracking ref), so no
   remote-tracking ref moves and no running gate sees shared Git state
   change. A remote whose name holds `=` cannot be kept out that way, and the
   push is refused until it is renamed. It runs without hooks, without a
   prompt and under a deadline. A push the remote rejects as not a
   fast-forward is refused: someone else's commits are on that branch.
3. Find the open request for the branch, or open one. Its body lists the
   landed tasks, names the gates that passed, each gate's name and command as
   code on one line, and names the tracker item the
   plan was read from by key and link (`planItem`,
   `packages/core/src/intakeStatus.ts`). A Jira issue key also ends the
   title, which is how Jira links a request to its issue. The item's title is
   never copied and no closing keyword is written: intake closes the item
   once the plan of it is complete. The item comes from the intake records
   alone, with no tracker call and no token, and a record that cannot be read
   is logged and leaves the request without the line. The plan's and the
   tasks' titles are posted through `postedTitle`
   (`packages/core/src/intakeText.ts`), which keeps their paths and breaks every
   `@name`, `#12`, `!12` and `GH-12`, so no title notifies, links or closes
   anything.
4. Save the delivery in the checkpoint (forge, number, URL, delivered head) and
   set the phase to `review`, right after the forge confirms the request.
5. Remove the plan checkout and its build output
   (`packages/core/src/deliveryCheckout.ts`). The local plan branch stays.
6. Report `delivered`, with the URL. The run ends and releases its lock.

A run in `review` shows as "in review" on both dashboards. It is not live, not
failed and not stopped: nothing repairs it and nothing waits for a person
inside makina.

**Nothing is held in review.** A request may wait for days and take several
rounds, so a run in review holds nothing its request lacks: no checkout, no
build output, no role session and no process. The remote branch and the
request are the work, and the local plan branch and the delivery record are
what a later step starts from. Each look at the request is a short read by
the host. A feedback round, a second delivery and a landing each attach a
fresh checkout to the kept branch (`registerIntegrationWorktree`), and a
round's architect and reviewer are new sessions.

The checkout is removed only when that can lose nothing: the run rests in
review with no round recorded, and the checkout is on the plan branch, at the
delivered head, with no uncommitted change. Otherwise it is kept and the log
says why. A failed removal is logged and never changes the outcome. A stopped
run keeps its checkout, as any stopped run does.

A delivery fault (no token, a refused push, a forge error after the retries)
is a stop with its cause, never a failure: an automatic repair cannot fix a
network or a permission. Running the plan again repeats the delivery, and both
steps are idempotent.

### Following the request

One look at a request in `review` reads its state from the forge without
taking a lock or starting a role (`packages/core/src/deliveryLook.ts`). It has
four outcomes.

**Merged.** Under the run lock, with no admission and no role:

1. Refuse a request whose target branch is not the configured base branch: it
   was merged somewhere else.
2. Fetch the remote base by URL and prove the merge on it
   (`packages/core/src/deliveryMerged.ts`). Where the forge names the merge
   commit, that commit must be an ancestor of the fetched base. Where it names
   none (the GitHub API version this client asks for no longer returns it),
   the fetched base must hold the request's changes: the merged head (fetched
   from the forge's own ref when it is not the head makina pushed) is its
   ancestor, or merging that head into one of the newest 200 commits on the
   base's own line changes nothing there, which is what a squash or a rebase
   merge leaves. A later commit on the base does not undo that proof; a base
   rewound past the merge fails it. Without the proof nothing changes and the
   run stays in review.
3. Fast-forward the base checkout to the fetched base. If that is not
   possible, prove that every commit on the local base that the remote base
   lacks is an ancestor of the merged head, then move the base checkout to the
   remote base. The base checkout must be on the base branch. Its uncommitted
   changes are carried across the move; nothing changes when a file the move
   changes holds one (the reason names the files), or when the move past
   merged commits would unstage a staged change. The move holds only from the commit that was
   judged: a checkout that left that commit or the base branch meanwhile is
   put back, and nothing changes.
4. Save the phase `landed`.
5. Remove the integration checkout and the local plan branch, as a local
   landing does. A plan branch that holds commits neither the merged head nor
   the base holds is kept, and the report counts them.
6. Report `completed`, naming the request, and the merge commit when the forge
   names one.

**Closed without merging.** The run is saved as stopped with that cause the
first time the close is seen: by a look, by the start of a run already stopped
(`answerDeliveredPlan`), or by the delivery, which reads the recorded request
before any fetch or push and then publishes nothing. The record is marked
`closed: true`. Only a record that says so lets a delivery open a new request,
and no mode resumes such a run. A mode reads the record again in its own start
and leaves such a run. A delivery that finds the request merged after all marks
the record `closed: false`. The plan branch and the checkpoint keep the work.

**Changes requested.** A feedback round, below.

**Still open.** Nothing changes.

### Feedback rounds

A round starts when a trusted person asks for changes:

- GitHub: a review in state "changes requested", submitted after the cursor,
  by an owner, member or collaborator whom GitHub says may write to the
  repository (its `admin` or `write` permission), never a bot. A line comment
  counts from the time its review was submitted.
- GitLab: an unresolved discussion started by a project member with at least
  the Developer role, after the cursor.
- Azure DevOps: a comment in a thread that is still active (or pending), after
  the cursor, by a person named in `azure.reviewers`. Azure DevOps has no
  lookup of who may write to a repository, so nobody is trusted unless the
  settings name them; a comment in a resolved thread never starts a round.

A comment alone starts nothing. The round then carries every trusted comment
since the cursor. One look asks the forge about at most 20 people
(`packages/core/src/feedbackLookupCap.ts`, shared by GitHub and GitLab): first
those who ask for changes, then the others, oldest feedback first. When more
wrote, the cursor moves only up to the first feedback by a person not yet asked
about, so the next look reads on from there. The look fails, and no round
starts, when the forge cannot answer, when more than 20 people ask for changes
and none of the 20 asked about may write, or when the oldest unread feedback is
by a person past the limit.

The token's account is often a person's own, with write access, so a comment
makina posts would read as a trusted note. Nothing in a comment's text marks
it. Instead `Forge.comment` answers the id of the note it posted, a round
saves that id in the delivery record (`posted`, the newest 64) with the
checkpoint, and every feedback read leaves those notes out before it judges
whether changes are requested. A crash between the post and the save leaves a
comment that a later round quotes among its notes, as a note of the token's
account.

A round is a run of the plan, because it needs roles
(`packages/core/src/feedbackRound.ts`). It is admitted on the checks that
still say something about a finished tree: the repository checks, the one
plan in flight and the role models. The readiness proof is skipped, since no
task runs again. The round then:

1. Records itself in the delivery record (`round`: the cursor it will move
   to, and the commit it may keep) and leaves `review` for an active phase,
   so a crash is found like any abandoned run.
2. Gives one architect, with the implementing rules, the feedback in the plan
   checkout. The notes are quoted data with their author, file and line, at
   most 2,000 characters a note and 24,000 in all.
3. Refuses work that moved the branch, changed protected plan records or
   changed nothing, exactly as a plan gate correction does.
4. Commits the tree the architect left, without hooks.
5. Has a fresh read-only reviewer judge the diff against the feedback. Only
   an acceptance with no finding keeps it; anything else is restored. A
   discarded answer is tried once more, by a second architect told why. A
   reviewer whose session was lost, or that gave no verdict, is replaced by a
   fresh reviewer of the same answer, up to three times.
6. Runs the final plan gates on the answered tree and records the head they
   passed on.
7. Pushes that head to the request's branch, never forced, posts one comment
   that names the commit and whose notes it answers, and saves the record
   with the new head, the round counted and the cursor moved. The run rests
   in review again, and the checkout the round attached is removed
   (`releaseCheckoutInReview`), as it is after any round that leaves the run
   in review.

`caps.review_rounds` (default 5) bounds the rounds of one request. A round
never ends as a failure:

- No accepted answer: the run stops, says so on the request, counts the
  round and leaves the cursor, so the feedback is not dropped.
- The final gates refuse the answer, or the push is refused: the run stops
  and keeps the answer in the round's record; a resume gates or pushes it
  again with no new architect.
- The budget is spent: the run stops with one comment.
- A stop before the gates passed discards the round uncounted and rests the
  run in review. A stop after them keeps the gated answer for a resume.

A round interrupted by a crash or a reload is carried on from its record: the
plan checkout first returns to the kept commit, so no unreviewed work
survives. Discarding a round, or carrying one on, removes from the plan branch
only the commits the host itself made in that round; any other commit after the
kept one, such as a person's, stops the run with that commit and the commands
that return the branch, and nothing is changed. A delivered request whose
branch already changes host configuration (an earlier version delivered it)
stops its round without pushing anything: the answer is discarded and the
request stays as it was.

Steps 2 to 5 are the reviewed correction the plan gate correction also uses
(`packages/core/src/reviewedCorrection.ts`), with the feedback in place of
the failing gates.

**A stopped run whose request merged.** A person may answer the feedback by
hand and merge the request while its run is stopped. A start of that plan
looks at the request first (`packages/core/src/deliveryStart.ts`): when it
merged, the run is saved in review again and the merge lands it, so a resume
never delivers a merged request a second time. A look that cannot be taken
leaves the run stopped for an ordinary resume, whose delivery finds the
recorded request merged, pushes nothing and stops; the next start lands the
plan. A stopped run whose record says its request was closed is left for a
person and named once; a close not yet seen is found by the resume's own start,
which stops on it. A stopped run that still keeps a round's unpushed answer is
left to the round's own resume.

## Work sources and intake

For a source other than `plans`, intake reads one item into an approved plan
(`packages/core/src/intake.ts`). It never plans: the item is one plan, and each
of its open sub-items is one task of it, as written. An item without open
sub-items is one plan with one task. No discovery, plan author, packet author
or planning review runs for an item.

1. **Claim.** Write the item's record under the state home, then comment on the
   item that it is taken and mark it started. The record is the authority on
   what makina has already taken; the tracker is told, never asked.
2. **Read.** The source reads the item whole (`WorkSource.read`, GitHub only):
   the comments on it and on each open sub-issue, and GitHub's issue
   dependencies among the open sub-issues. Then one read-only architect reads
   the item with the repository, and one per task reads that task with the code
   it changes (`packages/core/src/itemReading.ts`). They do not design, split,
   merge or re-scope the work; they answer what the text does not say. A task
   its reader rejects is left out and the rest goes on
   (`packages/core/src/itemReadingParts.ts`); the item is blocked only when
   its own reader rejects it or none of its tasks can be worked.
3. **Record.** The host, not a model, writes the item's plan on the planning
   branch `plans/item-<key>` (`packages/core/src/itemRecord.ts`) and validates
   it with the validators every plan passes; no model reviews it. Then it
   comments on each sub-item and on the item with what its readers found.
4. **Approve.** `automatic`: approve the ready planning branch through the same
   function `/makina-approve` uses. `manual`: say that the item awaits
   approval and go on once a person has approved it.
5. **Implement.** The approved plan is an ordinary plan. Continuous mode runs
   it.
6. **Close.** When the plan of the item is complete on the base, close the
   sub-issues that were worked, comment and mark the item done; a sub-issue
   the reading left out stays open and the comment names it. The comment
   is recorded as posted before it is posted, so a retried close never posts it
   twice and a comment the tracker refused is lost.

**Progress.** While its plan runs, the item is told of its progress
(`packages/core/src/planFollowers.ts`):

- A role does not know where its work was asked for. An implementation report
  may carry an `update`, a short note for the people who asked for the work,
  and the packet that asks for it names no tracker
  (`packages/core/src/prompts.ts`). So one packet serves every tracker, and no
  role holds a token or calls a tracker.
- The host keeps a task's latest update in its checkpoint
  (`packages/core/src/taskUpdate.ts`) and posts it only once the task has
  passed its gates and its independent review and has landed. The comment
  says so, names the plan, how many of its tasks are done and the task's
  title, and quotes the note as the implementer's own.
- A delivery tells the item its request's link, once, when it opens the
  request.
- The id of each comment posted this way is kept in the item's intake record
  (`rememberPostedComment`, `packages/core/src/intakeRecord.ts`), so a later
  reading of the item never takes it for a person's.
- The followers of a plan are found from the intake records and the source's
  settings alone (`planItem`, `workSourceOf`). A plan no item published has
  none.
- A comment is tried once. A tracker that cannot be told is logged, and no run
  waits for it or fails for it. The task is recorded as told before anything
  is posted, so an interruption loses a comment and never repeats one.
- A role's words are posted through `postedRoleText`
  (`packages/core/src/intakeText.ts`): bounded, one line, without local paths
  or URL credentials, and with a zero-width space after each `@`, inside each
  `[~` and before the number of each `#12`, `!12` and `GH-12`, so no person,
  group or `@all` is notified and no issue or request is linked. A name the
  host made, such as a plan or a branch that holds `gh-12`, stays whole. A
  landed task's title is posted in the same form; `postedTitle`, which keeps
  paths, is for a request's own title and description alone. A feedback
  round's comment posts its architect's report in the same form.
- A text posted on a tracker or a forge names the work and never the tool:
  no comment, request title or request description holds makina's name, one
  of its commands or one of its files. The people who follow an item follow
  the work, and a person at the machine reads what to run in the
  conversation's notices. Intake's comments are worded in
  `packages/core/src/intakeComments.ts`; `packages/core/test/postedWording.test.ts`
  holds every posted text to the rule. One thing is outside it: a cause
  quoted from a failure is posted as the failure states it.
- A posted text is all that is sent. No adapter adds a mark, a signature or
  a credit to it, shown or hidden: in another team's tracker that reads as
  the tool advertising itself. Where makina must know its own comment again,
  it keeps the comment's id (see "Feedback rounds").
- GitLab runs a line that starts with `/` as a quick action (`/merge`,
  `/close`), also through its API and with the token's rights. Every note and
  description given to GitLab has such a slash escaped
  (`withoutQuickActions`, `packages/core/src/gitlabNotes.ts`).

An item whose reading is declined or fails is recorded as blocked with the
cause, and the cause is posted on the item. It is read again when its title,
its description or one of its sub-issues changes, or when a person names it
with `/makina-implement <item>`, which reads it again as it is. A reading that
a stop interrupts leaves the item for the next step, and an item whose reading
was interrupted twice is blocked. An item whose run stops or fails is not
blocked: its plan exists, a person resumes it as they would any run, and the
item closes when the plan completes.

### Reading an item

- **What is read.** The source reads an item's comments and dependencies when
  the item is taken, not at each poll, and the comments are no part of the
  digest that tells a changed item (`itemDigest`,
  `packages/core/src/intakeText.ts`). A comment counts only when its author is
  the repository's owner, a member of the organization that owns it or an
  invited collaborator, and no bot or deleted account
  (`chosenAuthor`, `packages/core/src/githubAuthor.ts`, the rule review
  feedback is read by too), and it is none of the comments makina posted,
  which are told by their ids kept in the item's record, never by their text.
  The newest 30 comments of each issue are read, each cut to 4,000
  characters. A blocker counts only when it is another open sub-issue of the
  same item in the same repository; a server without the dependencies API
  (404 or 410) is read as having none (`packages/core/src/sourceGithubRead.ts`).
- **The readers.** The item reader answers the toolchains, the setup commands
  of a fresh checkout, one baseline check that passes on the repository as it
  stands and that every task keeps passing, the checks the finished work is
  judged by, and notes on what the item lacks. A task's reader answers the
  exact files its task changes, its focused checks, which other sub-items must
  land first, whether it needs a shell from the start (then an architect
  implements it, else a developer) and notes on what its text lacks. Readers
  have no shell and edit nothing, and a reader that changed its checkout fails
  the reading. Each is told the commit and the base branch it reads. A reply
  is one JSON object parsed fail closed
  (`packages/core/src/itemReadingReply.ts`), with one format correction that
  restates the reply and never turns a rejection into a reading: a correction
  that discards a rejection leaves the first reply standing, refused. What
  only the machine can say is judged at the reply and refused like any other
  field: a touch that is a directory in the readers' checkout, a toolchain
  that is no program on the login `PATH`, and a check that runs a program
  installed under the home directory which the toolchains leave out
  (`packages/core/src/toolchains.ts`). A reader whose reply is still refused
  is replaced once by a fresh reader (`answered`,
  `packages/core/src/itemReadingReader.ts`); when that reader's reply is
  refused too, the item's reader fails the reading and a task's leaves its
  task out.
- **A task left out.** A task's reader rejects only a task that cannot or
  must not be done: one that its own text or the item's says is superseded,
  withdrawn, obsolete or already done, or one that contradicts itself. A gap
  is settled from the item's text and the code and said in the notes. A
  rejection never interrupts another reader. After each round of readers,
  every worked task that waited for a task the round left out, by the tracker
  or by its own reader, is read again by a fresh reader that is told what was
  left out and why, and is worked or left out by what it answers; the rounds
  end when one leaves nothing new out. A task whose two readers gave no
  usable reply is left out with the reason `no usable reading of it could be
  made`, followed by what the reply was refused for. The outcome's
  `reading.left` holds the sub-items left out, each with its reason, and
  `reading.tasks` the worked ones. When none can be worked the reading is
  `declined` with its `left` and
  the cause `none of its N open sub-items can be worked` (`noneWorkedCause`,
  `packages/core/src/itemQuotation.ts`).
- **The record.** `PLAN.md`, `ARCHITECTURE.md`, `STATUS.md` and one
  `tasks/01NN-item-<key>.md` per task, where the key is lower-cased with
  everything but letters and digits dropped (`335` gives `plans/item-335`,
  `ABC-12` gives `plans/item-abc12`). The record holds the worked tasks only
  (`workedTasks`, `packages/core/src/itemQuotation.ts`): a sub-item left out
  has no task file, feasibility row, execution route or dependency, and the
  item's quotation in `PLAN.md` names it under `leftOut` with its reason.
  Each task is a `chore`, so the size bounds of a junior task do not apply to
  it, at authoring or at admission (`juniorTaskIssues`,
  `packages/core/src/planTaskGrain.ts`), and its packet quotes the
  sub-item's title, description, comments and the reader's notes as framed data
  (`packages/core/src/itemQuotation.ts`), under a title and steps the host
  wrote. A reader of a record that must skip quoted text, as the invariant
  citations of a task are, reads it through `withoutQuotedData`
  (`packages/core/src/quotedData.ts`). A reading that does not end ready leaves
  no branch, checkout or record.
- **The order of tasks.** A task waits for the sub-items the tracker says block
  it and for those its reader named. Beyond that the host makes two tasks that
  change the same file, a lockfile aside, wait one for the other, so they never
  run at once (`packages/core/src/itemRecordGraph.ts`). A reader's dependency
  that would close a cycle is dropped; sub-items the tracker itself says wait
  for each other in a cycle fail the reading, and the item is blocked.
- **What is posted.** When an item is taken, that it is taken. After the
  reading, one comment on each sub-item left out, with its reason, one on
  each worked sub-item that says what its reader found, left out when it
  found nothing, and one comment on the item: what it is made of, which
  sub-items are left out, the baseline check, the checks the finished work is
  judged by, the notes on the whole item, the plan and branch, and what
  happens next. Each is posted once (`commentedOnce`,
  `packages/core/src/intakeContext.ts`): the record keeps a digest of the
  target and the text before the comment is posted (`noted`, the newest 400),
  and the id of every comment posted on the item and its sub-items (`posted`,
  the newest 1,000). The taken comment and the comment that an item could not
  be started go the same way, and an item that was read before is not told
  again that it is taken.
- **The close.** The record's `parts` are the sub-items that are worked, and
  they are closed with the item when its plan is complete. Its `left` are the
  sub-items left out: they stay open, and the completion comment names them.
  The record's `read` is set once a reading made it ready, and its file is at
  most 262,144 bytes.
- **Plans an earlier version authored.** An item whose record is ready on a
  branch of plans an earlier version authored (its `read` is not set), not yet
  approved, is read again; that branch is never approved in code and is left as
  it is, for a person to approve with `/makina-approve <branch>` or to remove.
  Authored plans a person already approved stay the item's plans.

### Sub-issues

A GitHub issue with sub-issues is one item, and its sub-issues are its parts
(`packages/core/src/sourceGithubParts.ts`), each of them one task of the item's plan. The source lists them with one more
request per issue that counts any, and a selected issue whose parent is also
selected is that parent's part, never an item beside it.

- **Trust.** A sub-issue's text is worked from, and it is trusted by descent:
  an open sub-issue of an item the source selected is part of it whether or
  not it meets the source's label, assignee and milestone conditions itself.
  The conditions select the item and are not asked of its parts. On GitHub
  only a person with at least triage permission in the repository can attach
  a sub-issue, as only such a person can set a label, so attaching one to a
  trusted item is that person's act of trust.
- **What refuses an item.** An open sub-issue that lies in another repository
  or has sub-issues of its own makes the source refuse the item, and so does
  a listing cut at the page cap; intake blocks a refused item before it
  claims or reads anything. The same holds for an item whose quotation, with
  its comments, is larger than one reader is given. A refusal names the
  sub-issues by number or address, never by their text.
- **Closed sub-issues** are done and are no task. The readers are told their
  keys and titles.
- **One task each.** Each open sub-issue is one task of the item's plan, as
  written. Its reader is shown its own text and comments whole, the item's own
  text for context and the other tasks by key and title
  (`packages/core/src/itemQuotation.ts`); the item reader is shown the item and
  every open sub-issue in one framed quotation.
- **Close.** The record keeps the keys of the open sub-issues the item was
  read with. They are closed in order before the item is commented on and
  closed; a refused close stops there and is tried again. The comment is
  recorded as posted before it is posted, so a retried close never posts it
  twice and a comment the tracker refused is lost. A sub-issue attached
  after the item was taken is not in the record and stays open.

### One item, end to end

When the settings name a tracker, `/makina-implement <item>` is the end-to-end
run of that tracker item (`packages/core/src/itemImplement.ts`): a number, a
`#number` or a ticket key such as `ABC-123` is an item, and a plan path or slug
is still a plan. A tracker source makes a number an item and never a plan
number; with `source.kind = "plans"` nothing changes. The run is the watch
scoped to one item (`IntakeInputs.only`, `WatchSession.item`, the record's
`item`), so everything above holds for it: the item is taken, read with its
open sub-issues, approved as `source.approve` says, its plan run and delivered
as `[delivery]` says, and the item and its sub-issues are closed when its plan
is complete.

- **Start.** The start is refused, starting nothing, when the item is not an
  open item the source selects and no earlier run took it (the refusal names the
  selection in force), when an earlier run already closed it, and while a watch
  or auto mode runs for the repository, since both would start the same plans.
- **Scope.** The run takes, continues and closes only its item, and starts only
  the plans its intake record names; another item's plans, and plans written
  by hand, are left alone. Their requests in review are still looked at, so a
  merged one lands and a closed one stops its run, but no feedback round is
  started for them.
- **End.** It ends, as one notice, when the item is closed, blocked (with its
  cause; running the command again reads it again as it is), read and waiting for
  `/makina-approve` (run the command again once approved), or left with plans
  none of which can start (a failed plan, a
  dependency that is not complete), or when the settings no longer name a
  tracker; it never polls for a tracker's new items.
  While a request is in review or a run is under way it waits like the watch.
- **Stop and reload.** `/makina-stop` or `/makina-watch stop` ends it, and a
  plugin reload resumes it scoped, from its watch record's `item`. It shares the
  watch's lock, so `/makina-watch status` names it as `Makina implementation of
  #<item>`.
- **Run it again** to carry on from wherever it ended: the intake record and the
  plans' own checkpoints hold the state.

## Continuous mode

`/makina-watch` starts it, `/makina-watch stop` ends it, and
`/makina-watch status` says what it is doing. There is one watch per
repository, bound to the conversation that started it. Each pass reads the
settings and the plans again and does the first thing that applies:

1. A run under way that the watch did not start (one a plugin load resumed,
   or one a person started): wait for it to settle.
2. Requests in review: look at each, oldest plan first, through the entry
   `/makina-implement <plan>` uses, which lands the plan, stops its run or
   runs a feedback round. A round that ended with the delivery record as it
   was (a person stopped it) is not started again: the watch then asks for
   the look alone, until the record changes.
3. With request delivery and a request still open: wait.
4. A plan to implement or resume: run it, as auto mode does. A plan is
   attempted once per watch, so a plan that stops or fails is left for a
   person and is never retried in a loop. A run started from a look at a
   request counts as that attempt, and so does a look that found the request
   closed. A stopped run whose record says its request was closed is left for a
   person and named once. The start reads the record again, so a close recorded
   after the choice leaves the plan too. A start that another plan in flight would
   refuse is a wait, not an attempt.
5. A new item in the source: one intake step.
6. Nothing to do, or a step that failed: say why once, wait
   `watch.poll_seconds`, then look again.

**Started by talking.** The main chat's model has a `watch` tool
(`packages/core/src/pluginWatchTool.ts`) with four actions. `start` and
`check` take a source as the person described it: the tool replaces the
`[source]` table (`editedSource`, `packages/core/src/configSourceEdit.ts`),
asks the tracker for the items the proposed settings select, and only then,
for `start`, writes the file and starts the watch through the same entry
`/makina-watch` uses. `stop` and `status` relay the command. The rules it
keeps:

- It writes `[source]` and nothing else. A source whose service table is
  missing is refused with the lines a person adds; the tool never writes
  `[jira]`, `[github]`, `[gitlab]` or `[delivery]`, which say where a token is
  sent and how work leaves the machine.
- The edit is refused unless the result parses and differs from the file only
  in that table. A source written as an inline table or dotted keys is refused
  rather than rewritten.
- Nothing is saved before the tracker answered for the proposed source, so a
  query the tracker refuses, a refused token and an unset variable change
  nothing.
- No answer carries an item's title or body: the selected items are named by
  key, bounded, and `status` is the watch's status for the reader `model`
  (`watchStatusText`), in which each step and each taken item names its item
  by key. Tracker text reaches a model only through the framed quotation of
  intake.
- A watch that already runs is not started twice: the saved source applies
  from its next pass. While `/makina-implement <item>` runs for the repository,
  a start is refused, nothing is saved, and the answer names that run.
- Every role is denied the tool.

With the defaults (`plans` source, local delivery) this is auto mode that does
not end: plans approved while it runs are implemented as they appear. The
watch and auto mode share the code that chooses and runs a plan
(`packages/core/src/modeRuns.ts`), and neither starts while the other runs,
since both would start the same plans.

**Stopping.** `/makina-watch stop` and the `/makina-stop` kill switch write the
watch's stop marker. The watch observes it at once, wherever it is: a wait is
cut short, the reading of an item is interrupted and the item stays for the
next watch, and a run the watch started gets its stop marker, unless it
already has one, and is awaited until it settled. Nothing is deferred to the
end of a pass. A stopped watch is off and does not resume. `/makina-stop` now
ends auto mode the same way; before, it stopped the current plan and auto mode
started the next one. Auto mode and the watch register with one lock-and-marker
scheme, the one plan approvals use (`packages/core/src/backgroundControl.ts`).

**Restart.** The watch records that it is on under the state home. A plugin
unload is not a stop: the record stays. A plugin load that finds the record,
no live watch and no stop marker resumes the watch in the conversation that
started it, from the instance loaded at that conversation's location, after
the load's own resume of saved runs has started; the watch's first pass waits
for those runs.

**Failures.** A step that fails (a tracker or forge that cannot be reached,
settings that do not parse, plans that cannot be read) is a notice with its
cause and a wait, never the end of the watch and never a tight loop. A run the
provider halts for good ends the watch, as it ends auto mode. A failure outside
any step ends the watch and turns it off, with the cause.

**Visibility.** Every step is a notice in the invoking conversation: what the
watch looked at, what it started, why it waits. A repeated wait is announced
once, not on every poll, and so is every other unchanged answer.

## Limits

- One item in flight with request delivery (see the decisions above).
- A run that stopped after its delivery is not in flight, even while its
  request is open: another plan may start, and that request is not looked at
  until a person runs the plan again. If the base moved meanwhile, that plan
  may need a repair before it resumes.
- The watch starts one feedback round per state of a request. A round a
  person stopped is not started again by the watch; `/makina-implement
  <plan>` runs it. A watch resumed after a reload has no memory of this.
- A feedback round whose request merged while it kept an unpushed answer
  still pushes that answer to the request's branch on its resume; the plan
  lands at the next look.
- A request that conflicts with its base is reported, not resolved. A person
  resolves it on the forge; makina then lands whatever was merged.
- Makina never merges a request and never deletes a remote branch.
- Git transport uses the credentials Git already has for the remote. A token
  in the settings authorizes API calls only.
- A reader may decline an item or a task and ask what its text lacks, but it
  asks no one: the item is blocked with the reason, and a person answers in a
  comment on the tracker and runs `/makina-implement <item>` again. Asking on
  the tracker and waiting for a reply is a later step.
- Jira descriptions are read as plain text; attachments, comments and linked
  issues are not read. The same holds for GitLab and Azure DevOps items:
  only a GitHub item is read with its comments and dependencies.
- Jira Data Center takes a personal access token only; a user name with a
  password is not supported.
- A GitHub server is asked for one of two REST API versions, `2022-11-28` and
  `2026-03-10`. A server that serves neither is not supported.
- Plain `http` is refused for every host but the machine itself, also inside a
  company's own network.
- A Jira Cloud query is checked by Jira's own strict parse before it is
  searched (`packages/core/src/jiraQuery.ts`), since Cloud's search answers an
  unknown field or project with an empty list. An accepted query is
  remembered for the process; a refused one is asked again at every look. The
  check needs the same permission as the search. Data Center refuses such a
  search itself and gets no extra request.
- A request names the tracker item its plan came from, and the item is told
  the request's link when the request is opened. For Jira, the key in the
  title is also what links them.
- Only an implementation report carries an update. Planning, review and
  repair roles return none; what the item is told of them is the host's own
  text.
- An item is told of a landed task once and without a retry. A landing that
  is adopted after an interruption tells nothing.
- The updates cannot be switched off for a source. A plan that came from no
  tracker item tells nobody.
- Sub-issues are read for GitHub only, one level deep, in the item's own
  repository. A GitLab issue's child items and a Jira ticket's sub-tasks are
  not read.
- An item's quotation is bounded: 8,000 characters of its description and
  20,000 of each sub-issue's (a longer one is cut in the middle, with the
  omission marked), the newest 30 comments of each issue at 4,000 characters
  each, at most 100 sub-issues and 262,144 bytes in all. An item past the last
  two bounds is blocked, not read in part.

## Phases

1. **Clients and settings.** The HTTP client, the two ports and their four
   adapters, the settings tables, the remote URL reader, and the removal of
   the token variables from role and gate environments. No behavior changes.
2. **Request delivery.** Remote Git operations, the `review` phase and the
   delivery record, delivery at the end of a run, the look and its three
   settlements, feedback rounds, and the run state on both hosts. Usable by
   hand: `/makina-implement <plan>` on a plan in review looks at its request.
3. **Sources and continuous mode.** Intake, its records, `/makina-watch` on
   both hosts with its stop and restart, and the kill switch ending auto mode.
4. **Selection.** The issue filter of a GitHub or GitLab source, GitLab issues
   as a work source, and the plan filter of the `plans` source.
5. **Sub-issues.** A GitHub issue's sub-issues read and closed with it, each
   open one a task of the item's plan.
6. **Servers a company hosts.** The REST API version a GitHub server is asked
   for, the failure of a certificate no trusted authority signed, and the
   settings of a GitHub Enterprise Server, a self-managed GitLab and a Jira
   Data Center.
7. **Progress on the item.** An implementation report's update, posted on the
   tracker item once its task has landed, and the request's link posted when
   a plan is delivered.
8. **Azure DevOps.** Azure Repos pull requests as a forge and Azure Boards work
   items as a source, signed in with a personal access token: the `[azure]`
   table, the Azure forms of a remote's address, the Azure issue filter (tags,
   an account's sign-in name, an iteration path) and the states a work item is
   moved to.
9. **Reading an item.** An item is read, never planned: its comments and
   dependencies on GitHub, one reader for the item and one for each task, and a
   plan the host writes and validates without a model's review.

## Constitution changes

`CONTRIBUTING.md` gains, in the same commits as the code:

- Safety: host authority. Approval by code only under `source.approve =
  "automatic"`; the local base follows the remote only by fast-forward or by
  the proven move; a push never targets the base branch.
- Safety: runs, stops and resume. The watch's stop marker in the four stop
  bullets; the `review` phase; delivery faults settle as stops.
- Safety: host authority, for sub-issues. An open sub-issue of an item the
  source selected is trusted by descent; a sub-issue a reader cannot work is
  left out and never blocks its item; the framed quotation is the only form
  in which an item's text reaches any reader or implementer; the sub-issues
  that were worked are closed before their item.
- Safety: host authority, for the watch tool. It writes only `[source]`,
  proves the source against its tracker before it saves, returns item keys
  and never tracker text, and is denied to every role.
- Safety: runs, stops and resume, for a run in review. It keeps no checkout:
  the checkout is removed once the request holds the work, and only when that
  loses nothing.
- Safety: host authority, for servers a company hosts. A certificate no
  trusted authority signed fails at once and nothing turns the check off; a
  listing's next page is followed only at the origin of its first request; a
  GitHub request asks for a REST API version the reply guards read.
- Safety: host authority, for progress on a tracker item. A role's words
  reach a tracker only where the host posts them, through `postedRoleText`: an
  implementation report's update, once the task has landed, and what an item's
  readers found; no role is told where its work was asked for; a comment that
  cannot be posted never holds a run back; no line given to GitLab is a quick
  action.
- Safety: planning, readiness and repair, and host authority, for reading a
  tracker item. An item is read, never planned; the host writes its plan
  record, which is ready by validation alone, with no model review; two tasks
  of an item never change one file at once; intake approves in code only a
  branch a reading wrote, never plans an earlier version authored; a tracker's
  comments are read only when an item is taken and only from the repository's
  own people, never a bot and never a comment the host posted; what the
  readers found is posted at most once; a blocked item is read again only when
  it changed or a person names it.
- Safety: host authority, for Azure DevOps. It cannot say who may write to a
  repository, so a pull request comment is review feedback only from a person
  `azure.reviewers` names; a note makina posts is a resolved thread, so it never
  blocks a branch policy that requires resolved comments; its token is a
  personal access token read from the variable (or keychain item) the settings
  name, like every other service's.
- Robust code and shared helpers. Every service request goes through the one
  HTTP client; tokens come only from the named environment variable, `gh` login or keychain
  item and never reach a record, a log or a role.
