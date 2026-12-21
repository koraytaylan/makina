# makina

A plugin for [Claude Code](https://claude.com/claude-code) and
[OpenCode](https://opencode.ai/v2/) that implements Makina's plan pipeline in
the host, not the prompt: `/makina-plan` makes the invoking
chat the planning orchestrator, which performs preflight itself and commissions
a discovery architect to propose one or more plans; meaningful choices return
to the user, otherwise authoring proceeds automatically.
Per-plan architects delegate individual task packets to reviewer-role authors,
then independent architects review each plan and the high-level integration.
The integration review also receives, computed by the host from the plans' own
records, every execution witness source of the batch that a pending task of
another plan changes: such a witness pins a fact about a file an earlier plan
will have rewritten by the time its plan starts, so the reviewer judges each one
before approval instead of the plan's start being refused and repaired later.
All plans are incrementally committed on an isolated `plans/<slug>` branch;
`/makina` browses that batch in the dashboard, and
`/makina-approve` squash-merges it into the configured base branch,
retaining the planning branch; `/makina-implement`
executes it with the factory state machine. The host drives every stage of
every dependency-ready task itself (see
[Implementation ownership](#implementation-ownership)): it starts a developer,
reviewer or architect subagent for exactly one stage's turn, titled with its
role and numbered task ID, on the per-role models configured in
`.makina/factory.toml [models]` (local settings, ignored by Git; an unset role inherits the main chat's selected
model, never its work turns). No model coordinates the stages.

The same core also runs as a Claude Code plugin, the second host, with the same
stage drive. Its install, commands and limits are in
[Claude Code plugin](#claude-code-plugin).

## Quick start

**Before you install**, have these:

- macOS, Linux, or Windows through WSL 2 (native Windows is refused).
- [Bun](https://bun.sh) 1.4.5 or later, Git 2.39 or later, `curl` and `tar`.
- Claude Code, OpenCode, or both. Installing for Claude Code also needs the
  `claude` program on your `PATH`.

**1. Install.** makina is installed by a script that downloads a GitHub
release; there is no npm package. No stable release exists yet, only
pre-releases of the `develop` branch, so ask for the newest of those:

```sh
curl -fsSL https://raw.githubusercontent.com/koraytaylan/makina/develop/install.sh |
  MAKINA_VERSION=develop sh
```

It asks which host to install for: `claude`, `opencode` or `all`. To skip the
question, or when there is no terminal (a script, CI), name the host:

```sh
curl -fsSL https://raw.githubusercontent.com/koraytaylan/makina/develop/install.sh |
  MAKINA_VERSION=develop sh -s -- install claude    # or opencode, or all
```

Only the hosts you name change; the other host's settings stay as they are.
Once a stable release is published, drop `MAKINA_VERSION=develop` and use
`https://github.com/koraytaylan/makina/releases/latest/download/install.sh`
instead.

**2. Restart your host.** Start a new Claude Code session or restart OpenCode.
A session that was already running keeps the makina it started with.

**3. Check it.** Run the installed command. If your shell cannot find
`makina`, run `export PATH="$HOME/.local/bin:$PATH"` first.

```sh
makina doctor
```

Each line is marked `ok`, `note` or `fix`; fix every `fix` line (it says what
is wrong and what to do).

**4. Use it in a repository.** Open your host in a Git repository and run:

```text
/makina-init                       # a short wizard that writes your settings; run it again to change them
/makina-plan <what you want built> # plan it; you answer only the choices that matter
/makina-approve [branch or N]    # approve the reviewed plans; bare, it approves every pending batch in dependency order
/makina-implement                  # build them, task by task, each one reviewed
```

`/makina-init` asks where your work comes from (plans kept in the repository,
or the issues of GitHub or GitLab, Azure Boards work items or Jira), how a finished plan is delivered, the
land strategy and how many tasks run at once, then writes `.makina/factory.toml`.
It works on whatever branch you are on and saves that branch as the base branch,
so any branch name works. Only plans kept in the repository add a commit (the
plan guide); a tracker source commits nothing. It needs a configured Git
identity for the repository's first commit. Run it again whenever you want to
change something: every question offers the current setting first, and before
anything is written it checks that the tracker and the forge answer with the
token from the variable you named (the token itself never goes in a file).
[Commands](#commands) lists every command.

**Update:** run the step 1 command again; with no host named it updates the
hosts makina is already installed for. **Remove:** run the script with
`sh -s -- uninstall`. Everything the installer does is described under
[Install](#install).

## Commands

| command | what it does |
| --- | --- |
| `/makina-init [path] [--skip-check] [--flag value ...]` | Sets up the current checkout, or a relative/absolute directory path (spaces allowed; missing parent folders are created; a refused or dismissed init of a new folder leaves no folder behind). `~` and `~/...` expand to your home directory; `~user` is refused rather than treated as a relative folder. Relative paths resolve from the current session directory; an explicit path initializes that exact folder rather than its enclosing repository. **The wizard.** Where there is a dialog to ask in (the OpenCode TUI, or Claude Code's main chat), asks one question at a time, each with options or a typed answer: where work comes from (plans written in this repository, GitHub or GitLab issues, Jira issues or Azure Boards work items, the last two behind one "Jira or Azure" option and a second question, with the server, the name of the environment variable that holds the token and never the token itself, and the label, query or approval each needs), how a finished plan is delivered (landed locally, or as a pull or merge request, on Azure DevOps too; for Azure DevOps it asks whether you use the hosted service or a server your company hosts, the collection and project when the remote does not name them, the repository for a delivery, the token's variable (`AZURE_DEVOPS_TOKEN` or `MAKINA_AZURE_DEVOPS_TOKEN`), the tag work items carry, and the people whose pull request comments count as feedback), the land strategy, how many tasks run at once, whether to add the plan guide, and a last confirmation. A typed answer that cannot be a setting (a token written where its variable's name belongs, an address that is not https) is asked again with the reason. Dismissing any dialog changes nothing. The wizard does not ask for role models: set them with `/makina-model` (or `/makina-config` on Claude Code). **Run it again whenever you like.** A folder that already has settings is asked again, and every question offers what the settings already say first, marked `(current)` or `Keep …`, so confirming each answer changes nothing and a changed answer is one pick or one typed value. The first question of a rerun states the settings in a line and asks which part to change: nothing (just check them), where work comes from, how a finished plan is delivered, or everything else; only the questions of that part are asked. Settings the wizard has no question for (an `api_version`, a source's `title` condition and the role models) are kept as they are, and a table whose answers did not change is left exactly as written, comments included. Choosing another source or another service drops the old one's own settings and offers nothing stale as a default. `--setup` marks the answers as a whole setup, so it needs both `--source` and `--delivery`: they are written as stated, and settings they do not state are not kept from the current file; without either flag it is refused before anything is written. The OpenCode dialogs send it with their answers. **The check.** The wizard never asks for a token: the tokens stay in your environment, and init asks for the name of the variable that holds each personal access token (`JIRA_API_TOKEN`, `AZURE_DEVOPS_TOKEN`, `GITHUB_TOKEN`, …); for GitHub it also offers the login of the `gh` command line, and every service the system keychain, which need no variable: choose the keychain and the check at the end asks for the token in a secure prompt of your system (a macOS dialog, or `zenity` or `kdialog` on a Linux desktop) that hides what you type and is never shown in the chat, stores it, and goes on, so the setup needs no second step. Where no such prompt can be shown, or you cancel it, nothing is stored and the check says to run `makina auth login`. Before it writes, init proves the answers against the services they name, with the variables as the host sees them: for the work source it lists what the settings select (a Jira query Jira refuses, a tag or state Azure Boards does not know, a repository or project the token cannot reach, a token variable that is not set, a rejected token), and for a delivery it asks the forge for a pull request on a branch no request uses, a read that writes nothing. It reports what each service said, with the tracker's own words and never a token or a remote's address. A failed check in the wizard offers to change the answers (they become the defaults), to save them anyway, or to cancel; flags whose check fails are refused with nothing written, unless `--skip-check` saves them, and a successful or skipped run says which in its report.  **Flags.** Where no dialog exists (a script, headless use) or the answers are already known, state them as flags: `--source plans\|github\|gitlab\|azure\|jira`, `--approve manual\|automatic`, `--labels`, `--assignee`, `--milestone`, `--jql`, `--started`, `--done`, `--site`, `--deployment`, `--email-env`, `--token-env` (`keychain` instead of a variable's name reads the token from the system keychain and writes `token_source = "keychain"`; for GitHub, `gh` signs in with the `gh` command line's login and writes `token_source = "gh"`), `--forge-token-env` takes the same two words, `--api-url`, `--repository`, `--project`, `--delivery local\|pull_request`, `--forge github\|gitlab\|azure`, `--forge-api-url` (a self-hosted forge API URL separate from `--api-url`), `--forge-token-env`, `--reviewers` (Azure DevOps: comma-separated sign-in names whose pull request comments are feedback), `--remote`, `--draft`, `--land-strategy`, `--concurrency`, `--architect-model`, `--developer-model`, `--reviewer-model`, `--guide yes\|no`; any flag skips the wizard, and what no flag states keeps what the settings already say (the defaults for a first setup: plans kept in the repository). `--skip-check` skips the check of the services; naming another source or delivery replaces that section's settings and keeps the rest; naming another forge alone moves the request there and keeps its `remote` and `draft`. For Azure DevOps, `--labels` are Boards tags, `--assignee` a sign-in name, `--milestone` the exact iteration path, `--started` and `--done` Boards states, `--api-url` the collection's address, and `--project` and `--repository` its names; with a plans or Jira source that delivers to Azure DevOps they fill `[azure]` and `--forge-token-env` names its token. `--forge`, `--forge-api-url`, `--forge-token-env`, `--remote` and `--draft` apply only to `--delivery pull_request`; with a local delivery they are refused. A delivery that already names no forge keeps naming none when no `--forge` is given; the forge is then the one the remote's host names. A flag that belongs to another source, a repeated or unknown flag, or a value that is not a valid setting is refused before anything is created. **What it writes.** The settings go to the local `.makina/factory.toml`, which Git ignores; every other setting and comment in the file is kept. A new `.makina/factory.toml` is created readable by you alone (0600) and a new `.makina` folder 0700; an existing file keeps its mode. When the answers change nothing, init says `Settings kept as they are in .makina/factory.toml: ...` instead of `Settings written to ...`. A settings file that is not valid TOML is refused with the line and column of the fault, and nothing of the file is quoted. The first run commits the ignore rules, as it always did. **What it commits.** Only plans kept in the repository, with the guide not declined, add a commit: `docs/plans/README.md` with the plan authoring/execution/status contract and `.makina/.gitignore`, as `chore(makina): initialize plan scaffold` on the branch you are on; existing scaffold files are never overwritten, and a rerun with no new files creates no commit. When a rerun moves the work to plans kept in the repository, the plan guide is added only when asked for (`--guide yes`, or Yes in the dialog); on a first setup it is added unless declined. A tracker source commits nothing: no guide, no scaffold. Your repository's Git hooks do not run on this commit. If the commit fails (for example Git has no identity to commit with), the files it would have committed are unstaged and removed before the error is reported, so a rerun recreates and commits them. makina names no branch of yours. A new or unborn repository keeps the branch Git gives it (`init.defaultBranch`) and gets an empty `chore: initial commit` on it; an existing repository is initialized on the branch it is on, so a detached HEAD is refused. That branch becomes the base branch: unless it is `develop` (the default), init saves it as `base_branch` and says so. When `factory.toml` already sets `base_branch`, the checkout must be on that branch, or init refuses and names it. Moves the same current session through the host API, confirming visible location or a matching durable `session.moved` event within 30 seconds rather than confusing admission with completion or waiting for the invoking chat to become idle; move failures retain the initialized repository and report a blocker. The outcome, success or failure, is displayed as an informational notice without starting a model turn. |
| `/makina-plan <objective>` | **On Claude Code** it admits one prompt to this chat that restates the goal, resolving every reference such as "option 2" or "that" from the conversation, and prints one start line; the chat's `plan` call with `action=direct` and the restated goal then starts a structured discovery, which proposes the plans, its open decisions are asked one by one in dialogs, each with its header chip and the recommended option listed first and marked `(Recommended)`, nothing is authored until they are answered, and a dismissed dialog (or a non-interactive session, where no dialog can be asked) ends the planning with a summary listing the unanswered decisions, never a guessed answer; a malformed proposal or revision (a proposal lists at most 20 plans, each objective at most 4,000 characters) gets exactly one format correction in its own session, and a reply still malformed fails the planning with the parse error; the ready planning branch is reported as a summary. A planning that fails or stops after its branch exists keeps the unreviewed batch, as on OpenCode, and its summary names the branch, checkout, record and reserved plans, then the `/makina-repair planning:<branch-slug>/<NNNN-slug>` that continues it and the Git commands that discard it; a later `/makina-plan` is told such a batch covers no goal, so the same objective is planned beside it under the next free numbers and a suffixed branch. The main chat can still call the `plan` tool (`mcp__plugin_makina_makina__plan`). **On OpenCode** it records the request and planning role in this chat, returning after admission; the main chat acknowledges, resolves every reference in the goal from this conversation, performs preflight itself, then calls `makina_plan` for discovery and authoring. Discovery proposes approach, plan count, boundaries, dependencies and material choices; only meaningful decisions pause for user input. Per-plan architects delegate every task packet to its own reviewer-role author; fresh independent architects resolve medium-or-higher findings in scoped plan reviews, then a separate high-level cross-plan review. One total `concurrency` cap covers all active workers, including nested packet authors; waiting architects release their slots. The host serializes scoped commits on each worker's behalf in a dedicated checkout on `plans/<one-to-three-word-slug>` (`-2`, `-3`, etc. on collisions), without switching or changing the user's checkout. When another planning batch reserves one of a new batch's plan numbers while the batch is being created, the new batch is refused before any architect runs, with nothing left behind, and planning again numbers it anew. Results return through the main chat's tool, never an idle child-only conversation. From the moment a planning is accepted the run panel shows it: a `Planning` block that says what runs now, with a row for each architect and reviewer, until the batch is ready. When the turn is the chat's or yours it says `waiting for this chat` or `Waiting for you` and claims no work. Its `stop` button, `/makina-stop` and `/makina-stop-plan <planning-id>` abort its roles, keep what was committed and refuse its further steps until you plan again. A planning that is declined, left unanswered, fails or is interrupted stays on the panel with its cause and what to do next (`start again`, or `repair it` once its branch exists) until the same goal is planned again or you `dismiss` it. |
| `/makina-approve <branch or N>` | On Claude Code it runs in this session without a model turn: a bare or targeted `/makina-approve` in an interactive session asks in a dialog first (its `Approve it ✓` choice or Cancel; only the picked confirm choice approves, so typed text never does, and cancelling admits nothing), and otherwise it only names the batch it would land and approves with `--yes`. **On OpenCode** a typed `/makina-approve` in the TUI asks the same question first (`Approve it ✓` or Cancel; a cancel or a dismissal sends nothing and says `Approve cancelled; nothing changed.`; a typed `--yes` skips the question), then sends the server's `/makina-approve` with the same arguments to the session, and says `Open a session first: the command is sent to it.` when no session is open; the TUI's command takes the typed name before the server's, as `/makina-init` does, and the server's command, which lands the approval without a question, is the one the panel's press and headless clients reach. Explicitly approves the entire reviewed batch: validates its exact reviewed commit, clean planning checkout, and all plan contracts, then prepares a squash commit in isolation and fast-forwards the configured `base_branch` checkout to it; no Git hook of the repository runs on either step. Run it on that base branch with all changes under `docs/plans/` committed. Approval preserves unrelated staged, unstaged and untracked changes. Conflicts, changed review evidence and numeric plan collisions stop approval without modifying your checkout. Retains the planning branch and worker commits; never implements or deletes an unapproved batch. With no argument, approves every pending (unapproved) planning batch, one after another in dependency order (a batch whose plan depends on another pending batch lands after it), since approved branches stay listed after approval; each batch is validated exactly as an explicit approval. The run stops at the first batch that is refused, or stopped by `/makina-stop`, after an earlier one landed, reporting the batches that landed and that batch, and leaving it and every later batch unapproved; a refusal of the first batch fails the command as an explicit approval would. When none is pending, a lone retained approved batch reports its idempotent approval; otherwise the candidate branches are listed and the command is refused directly, without a background start. The approval runs as host-owned background work: the command returns once admitted, the report arrives in the invoking conversation when it settles, and `/makina-stop` or a plugin unload cancels it before anything more lands; batches that already landed stay landed and are named in the report. While it runs, the run panel shows an `Approving` block with a `stop` button; an approval that is refused stays there with its cause and `approve again`, a batch whose branch moved after its review is shown as `Changed since its review` with `review it` instead of an approval, and an automatic approval the watch could not make is shown with its cause. With `--start`, both interactive dialogs explain when implementation starts and ask for `Approve and start ✓` or Cancel. A final `--start` after the target (`/makina-approve <branch or N> --start`, or a bare `/makina-approve --start` for every pending batch; on Claude Code in either order with `--yes`) also starts the run: when the approval lands and publishes exactly one plan, makina attempts to deliver the outcome notice and then starts that plan even if the notice fails (the log records the delivery failure), as a typed `/makina-implement <plan>` would start it, with its own start line, and that outcome ends at `planning branch retained.` without the `implementation not started.` every other approval ends with; when it publishes several plans nothing is started and the outcome ends with `Start them one after another with /makina-implement.`; an approval that fails, is stopped or ends early after landing some batches starts nothing. With `--start`, `/makina-stop` also covers the wait for the report and admission of the new run. A stop during that handoff leaves the published plan in place. |
| `/makina` | **OpenCode**: opens the TUI dashboard for published plans, pending planning batches, and legacy drafts; expand a plan to browse its documents and task packets. Pending plans show their planning branch and explicit approval command and cannot run before approval; a planning batch without an independent review yet shows a `· unreviewed` suffix, and no approval command, until a repair reviews it (`/makina-repair planning:<branch-slug>/<plan>`); a plan whose `depends_on` dependencies are not yet complete shows a `· blocked` suffix, a `Blocked:` line on its detail page, and is refused on `i` with each blocker named, exactly as a run's admission judges it. A plan delivered as a pull or merge request shows `in review` with `Awaiting the merge of <url>` until the request is merged: its run is not live, failed or complete, so nothing repairs, resumes or stops it, its dependents stay blocked, and `i` only says `in review: awaiting the merge of <url>`. In the dashboard, `i` runs or resumes the selected plan, `s` stops its live run after a confirmation, and `t` asks to retry a selected failed task after a `Retry it ✓` confirmation. The same eligibility checks apply as for `/makina-retry-task`. **Claude Code**: in an interactive session, bare `/makina` opens the dashboard pane with the same plans and live runs, pressing a task's card opens its detail tab, whose `agent` button puts its role's agent in the main view, and its buttons run `/makina-approve`, `/makina-implement`, `/makina-stop-plan` and `/makina-retry-task` after a confirmation dialog; where no pane is drawn, it prints a text summary that opens with the state word and one line for each piece of work under way, then the plans. **The work from your tracker.** When the settings name a tracker (Jira, GitHub or GitLab issues, Azure Boards), both dashboards also list the open items its source selects, using the token from its variable. The OpenCode dashboard and sidebar and the Claude Code pane show local plans and intake records immediately. While the tracker refreshes, they label the refresh and keep the previous list visible until the tracker answers. The dashboard reuses results for 30 seconds, the sidebar and pane for five minutes. Failures slow retries to at least a minute, doubling up to ten minutes. Each item shows where makina has it (`available` to take, `deferred` with the earliest retry time if GitHub returns incomplete item data, then `planning`, `ready` for your approval, `blocked` with its cause, `approved` with its plans, `done` after closure or `completed` when the tracker state was left unchanged), items makina took that the tracker no longer lists stay in the list, and a tracker that cannot be read says why in the list while the plans stay. The OpenCode header names the tracker and its item count, and `w` switches the detail pane between the tracker's work and the selected row; the Claude Code pane draws them in its `Queue` tab, and the text summary lists the items after the plans. A tracker's text is shown as plain words. | **Dependencies between plans.** A plan whose `PLAN.md` has `depends_on` shows what it needs, each need marked `✓` complete, `○` still to do or `✗` missing or unreadable (a need is complete exactly when admission would accept it: marked complete in both its own `STATUS.md` and the roll-up board), and a plan shows the plans still waiting on it as `unblocks`, which is empty once they are released. OpenCode adds `needs 0001 ✓ · 0003 ○` and `unblocks 0005` to the plan's row and, on its detail page, a `Needs:` list with the reason each unfinished need blocks and an `Unblocks:` line; Claude Code draws the same two parts as a line under the plan's row in its `Plans` tab, and the text summary appends them to the plan's line. Plans are named by their number. A proposal not yet approved has none, since it is judged at its own run. |
| dashboard pane (Claude Code) | Not a command: the pane `/makina` opens in an interactive session, titled `Makina`, drawn from the same Now view as the OpenCode run panel (below). A header names the state at the right (`working` and `repairing` with a spinner, `needs you`, `in review`, `watching` or `idle`; `✗ needs you` when what needs you is a failure), under it a strip of tabs, `Now`, `Plans N` and, when the settings name a tracker, `Queue N`, then a tab for each task you opened, and a footer with the view's hint and, while work is running, `/makina-stop stops every run`. **Now** shows each piece of work as a block: its subject, a rail of its steps with the current one lit, one sentence and, once there are tasks, a progress bar with its counter. Under it a card in a rounded border for each task or reading under way, with a row for each agent at work in it (every reader of an item being read, the reviewer of a task, each gate, the architect correcting the final gates or repairing a run), then what waits, what is done and what was left out. A reading shows its item's block with a row for each reader, so work is never drawn as idle while readers run. At rest it says `Nothing is running.` with what the watch does next. A card, a row or a block ends in the buttons its work allows: `approve` (an approval of a batch that holds one plan also offers to start it), `read it again` and `continue` (a tracker item), `take it`, `start`, `resume`, `check it now` (a request in review, looked at now), `review it` (a proposal that cannot be approved yet), `retry <task>`, `open its log`, `open the plan` (the plan's documents in a tab of the pane) and `stop`; a block of running work carries its `stop` after its subject line. A button that runs a command asks in a dialog first (`Approve it ✓`, `Start it ✓`, `Resume it ✓`, `Stop it ✓`, `Retry it ✓`, `Check and act ✓`, `Take it up ✓` or `Review it ✓`; an approval that may start its plan offers `Approve and start ✓`, `Approve only` and `Cancel`) and, once confirmed, runs `/makina-approve <branch>` (with `--start` when you chose to start it), `/makina-implement <plan or item>`, `/makina-stop-plan <plan>`, `/makina-retry-task <plan> <task>`, `/makina-repair <proposal>`, `/makina-watch` or `/makina-watch stop` exactly as typed, with the same refusals; the result, a refusal included, is shown as a toast and on the transcript, and a cancel, a dismissal or typed text runs nothing and says so. A press of a button whose earlier press is still running runs nothing and shows the toast `<button> is still running; the pane updates when it is done.` Where the terminal draws no buttons, each action that runs a command is a dim line under its card, row or block, `<button>: /<command> <arguments>`, so the way on is still shown. A row that names a request shows its address on a dim line under it, whole when it fits and cut at its end otherwise, and while auto mode or the watch runs a dim status banner under the tabs says so. A press on a task's card opens its detail tab with the task's header, its full log read a page at a time from `.makina/factory/<plan>/task-logs/`, and an `agent` button that puts the task's latest role in the main view. `open the plan`, and a press on a plan's name in the Plans tab, opens the plan's tab, labelled `plan 0007`: the plan's title and state, then every document of the plan as the dashboard reads them, a plan waiting for approval on its planning branch included (`PLAN.md`, `ARCHITECTURE.md`, `STATUS.md`, then the task packets), each under its path, read a page at a time and kept while it did not change; at most 5000 lines are shown, cut at 1000 characters each, and a document that cannot be read says why. an `open the plan` that names no plan selects the Plans tab. **Plans** lists every plan of the checkout, newest first, as a table: a mark in the plan's color (`●` running, `◼` stopping, `✓` done, `✗` failed, `⏸` stopped, `○` waiting, `◇` awaiting approval, `◎` in review, `?` unknown), the slug in bold and its title dim, its status and progress, and its run time and spend while every row keeps half the width for its name. Where the terminal draws buttons a row ends in `start` (a plan auto mode would offer, with no run yet), `resume` (a run that stopped, failed or was interrupted), `stop` (a live run, a run under automatic repair or one behind an unverified lock) or `blocked`, which runs nothing and shows each dependency that keeps the plan from starting; a stopping, landed, completed, proposed, in-review or unreadable plan has none. The cause of a stopped, failed or interrupted run, or the request a plan in review awaits, sits dim under its row. **Queue** lists the open items its tracker selects, each with where makina has it and a blocked item's cause, and under an item each sub-item left out with its reason. Until its rows arrive the Plans tab reads `Loading plans...`, and an empty checkout shows the no-plans text. The pane opens by itself when work starts and when work starts needing you (a plan waits for approval, a run fails); a close by you stays until something new happens, and at start only work opens it, so a failure an earlier session left does not. It opens without taking the keyboard, and only in the main chat; where the terminal cannot place it, one toast says `makina: <subject> — <sentence>. /makina opens the dashboard.` The pane redraws when the engine reports something new (a task's stage or log line, a role milestone, a notice or a report), when an item reading or a planning card or the watch's activity changes, after each press, and on the engine's own pace, so that a clock in it moves and work another process does in the checkout shows: every 2 seconds during active work or repair, every minute otherwise. The pane itself starts no timer. A read of the view that fails leaves `makina: dashboard data could not be read` with its cause, and when the mod gives up on the engine the pane says the connection is lost and how to reconnect, instead of the view it drew last. It also redraws when a tracker item's record, the settings, an approval or the main chat's model changes. Where the terminal is too narrow to draw it, `/makina` prints the text summary instead. |
| progress band (Claude Code) | Not a command: while any work is under way, an interactive session shows a band above the prompt with the first block of the Now view on one line: its subject, its current step and its sentence, with the tally bar and counter while tasks run, for example `0001-add-widget · implement · ████░░░░░░ 2/5 · 3 working`. It draws nothing when nothing is under way, and shows `makina: run progress could not be read` when the view cannot be read. It redraws when the dashboard pane does, at the engine's pace: every 2 seconds during active work or repair, every minute otherwise. |
| run panel (OpenCode) | Not a command: the wide session panel shows the Now view of the checkout, the same words the Claude Code pane shows. A header names the state (`working`, `needs you`, `repairing`, `in review`, `watching`, `auto` or `idle`; auto mode's or the watch's own line sits under it while work is under way). Each piece of work is a block: its subject (a tracker item or a plan), a rail of its steps with the current one lit (`read`, `approve`, `implement`, `gates`, `closed`), one sentence and, once there are tasks, a progress bar with its counter and tokens. Under it, a card in a rounded border for each piece of work under way, with a row for each agent at work in it (every reader of an item being read, the reviewer of a task, each gate, the architect correcting the final gates or repairing a run), then what waits, what is done and what was left out. A reading shows its item's block with a row for each reader, so work is never reported as nothing while readers run. **A repair** is on the view from the moment its command is accepted to its end, as one block: what it is doing (or that it waits for this chat), its roles and log, and a `stop` button. It names the plans or planning batch it repairs; several plans share the one block, which lists the others; a repair that names none has the single step `repair`. While a batch is under repair the view offers neither its approval nor its review. A repair that fails, is rejected, needs your answers or is interrupted by a reload stays as `Repair failed`, `Repair rejected`, `Repair needs your answers` or `Repair interrupted`, with the cause, the questions and `repair again`, until the same repair starts again or the plan moves on; a repair you stopped leaves nothing. The automatic repair of a run or of a refused start says the blocker it works on. **A run says which step it is on**: `Starting` through the readiness proof of a start or a resume and the setup before the first task; then `Implementing`, `Final gates`, and each step after them by name (`Final review`, `Fixing the combined work`, `Landing the plan`, `Cleaning up`, `Delivering the plan`). Work that holds a plan without running its tasks says so and offers no stop: `Checking request` for your look at a delivered request, `Landing the merged request`, `Recording the closed request` and `Recovering the saved run`. **Work that is not a run** is on the view from its start: `Resuming` for each run makina resumes by itself after a reload, before it waits for anything; `Auto mode is on`, with what it is on; `Reading the item` for `/makina-implement <item>` before its watch begins; and, on Claude Code, `Checking the role sandbox` for the probe on an unproven release. Resuming, auto mode and the item reading each have a `stop`: a stopped resume is not tried again by itself, and a stopped auto mode starts no further plan. When one of these ends without what it was asked for, or makina refuses a start, it stays with its cause, and with a new try where there is one, until the same work starts again or you dismiss it. **The watch** says which step it works on and, after a minute, for how long (`Watching … · taking work from GitHub · for 5m`), and the state reads `working` while it does; the run of one tracker item reads `Implementing #7`, not `Watching`. It offers `stop the watch` (`stop` for one item's run), `/makina-stop` stops it too, and once asked to stop it reads `Stopping the watch` until it ended. A pass that could not do something (a refused tracker call, unreadable settings, a request it could not look at, a failed close) shows `Watch is held up` with the cause, or `Watch waits to retry` with the time a service named, until a pass does without it. A watch or an item's run that ends without what it was asked (a failure, a halt, nothing to do, a changed tracker) or that was not resumed after a reload stays with why and `start the watch again` or `run it again` until the next one starts. Taking, approving and closing a tracker item each show on the item's block while they run; the `watch` tool's check of a source shows `Checking the source`; `/makina-init` shows that it waits for your answer or checks the services its settings name. A role's provider wait, retry, compaction or long turn adds a line to its card's log. On Claude Code a session you stopped shows that no role can start until you send a message, and a full host shows `Waiting for an agent slot`. At rest it says `Nothing is running.` with what the watch does next, or how to start work, and lists what waits for you, what is parked and what is next. There is no plans list. **Actions.** Every action of a card, a row or a block is drawn under it as `▸ <label>  <command>`: the label in the accent color (bold for the one the state is waiting for) and the command dim, as you would type it (`/makina-approve <branch>`, `/makina-implement <plan>`, `/makina-stop-plan <plan>`, `/makina-retry-task <plan> <task>`, `/makina-watch`, `/makina-watch stop`; the action that opens the plans shows `/makina`; an action with no command to type draws nothing). A left press on the line runs it: a dialog asks first (`Approve it ✓`, `Start it ✓`, `Resume it ✓`, `Stop it ✓`, `Retry it ✓` and the like, with Cancel; an approval that can also start its plan lists `Approve and start ✓`, `Approve only` and Cancel). A confirmed stop goes straight to the dashboard’s stop marker, even while the session is busy. The toast says whether the stop was requested, the run already ended, or the request failed. Other commands go to the session the panel shows. The toast says `Queued` during a running turn or `Sent` when idle. The reply or refusal arrives in the conversation. A cancel or a dismissal sends nothing and says `<label> cancelled; nothing changed.`; with no session it says `Open a session first: the command is sent to it.`; a send the host refuses is shown as an error. A press of an action already sent says `<label> was already sent; the panel updates when it takes effect.` until the panel no longer shows that action. You can also retry after two minutes, once the session that queued the command is no longer busy. Each command belongs to the checkout and session the panel showed. If either changes before a press or during confirmation, Makina refuses the action and refreshes the panel. A press on the plans action opens the dashboard with that plan selected. A row's address, when it has one, is its own dim line under it, cut at its end. A press on a task's card or row opens that task's detail in a tab beside the `Now` tab, with its header and every line of its log read from its task log (`.makina/factory/<plan>/task-logs/`, newest 1000 lines). The panel reads everything from disk every two seconds while active or retrying and backs off to every ten seconds while idle, never starting a poll while another is in flight; a change to the work it shows outside a run, such as a repair just accepted, is read at once, and says `Loading Makina runs…` until the first one settles; the open items of a tracker, of which it lists the next few nobody took, it reuses a recent listing for up to five minutes. When a poll fails with nothing drawn it reads `makina: <cause>`; under a drawn view the last view stays with `makina: refresh failed: <cause>` beneath the header, and each part that could not be read adds its own `makina: <what> cannot be read: <cause>` line, each cut in the middle of the cause to fit. The panel measures its width and cuts titles with an ellipsis rather than wrapping them, counting wide glyphs by their display width; under 44 content columns a rail names only its current step and its place (`implement · step 3 of 6`) and a card drops its track and totals but keeps its agent rows. The palette's `Toggle the wide Makina run panel` (`makina.run.panel`) opens and closes the panel, which OpenCode sizes at half the terminal and lets you drag wider. The panel opens by itself by one rule: when work starts and when work starts needing you, once for each reason; a close by you stays until something new happens, at start only work opens it, and it never replaces another panel (see the footer paragraph below). |
| `/makina-implement <plan-dir or N>` | **With a tracker as the source**, GitHub, GitLab and Azure Boards accept positive decimal item numbers such as `335`, `#335` and `0335`. Jira requires a key such as `ABC-335` and refuses a bare number. Use `/makina-implement plan:335` to select local plan 335 with any tracker. Without a tracker, a bare number still selects a plan. For example, on GitHub `/makina-implement 335` implements issue 335 and its open sub-issues end to end, with no model turn, on either host. It is the watch scoped to that one item: makina takes the item, reads it with its sub-issues and adds what each needs as a comment on it (the item is one plan and each open sub-issue one task of it, as written; nothing is planned), starts work with no approval or waits for your `/makina-approve` as `source.approve` says, implements its plan, delivers it as `[delivery]` says, and applies the configured tracker update when its plan is complete. One notice ends it when the item is complete, blocked, waiting for your `/makina-approve` or left with work that cannot start, or when the settings or remote change or remove the tracker, and running the command again carries on and reads a blocked item again as it is, unchanged or not, so a question a reader asked and you answered in a comment needs only the command again. It only looks at the requests of other plans in review: a merged or closed one is settled, and no feedback round is started for them. It is refused, starting nothing, for an item the source does not select, one an earlier run already completed, and while a watch or auto mode runs; `/makina-stop` ends it and a plugin reload resumes it. A local plan number (`plan:335` or a bare number without a tracker) selects the single matching published `NNNN-slug` entry under `docs/plans/`, even if a same-number directory exists elsewhere. An ambiguous number or a published entry that resolves to a different slug is refused. A bare plan slug selects its published record under `docs/plans/` even when the checkout root has a directory with the same name. An explicit path such as `./0001-example` or `./335` selects that path. If the resolved target changes between the command’s precheck and admission, the start is refused and you can run the command again. A bare `/makina-implement` is unchanged. The rest of this row describes a plan target. **On Claude Code** it runs in this session without a model turn: the target is checked read-only (a target that cannot be loaded is refused and starts nothing), the run is admitted, and one start line is printed, such as `Implementing 0001-add-widget; /makina-stop-plan 1 stops it.` (a refusal keeps its full text, and a start handed to an automatic repair says so); the final report arrives as a summary. The host advances each task through its stages itself (see "Implementation ownership" below). On Claude Code a bare `/makina-implement` starts auto mode, without a model turn: it resumes the plans whose run stopped, failed or was interrupted, then implements the plans that are left, one after another, each group in plan-number order, until no unfinished plan is left. A plan the dashboard would not offer is never run: a proposal, a landed plan, a plan in review, a live or stopping run, an unverified lock, a plan behind its dependencies, or a plan whose own record states it completed. Each plan is run at most once, so a plan that fails is reported as still unfinished instead of being retried in a loop, and the mode ends with a summary naming what is left, a plan in review among them until its request is merged. `/makina-stop` ends the mode as well as its run, with a notice that says how many plans it attempted, and a bare `/makina-implement` is refused while the watch runs, since both would start the same plans. A start an automatic repair takes over is not unfinished until that repair ends: the mode waits for the repair and the run it hands over before it moves on. A plan whose automatic repair the provider rejected permanently (such as an exhausted credit balance) ends the mode at once as `Makina auto mode aborted: …`, since every plan after it would fail the same way. A plugin reload does not end the mode: the run it interrupted keeps an automatic resume request that names auto mode and lists the plans it already attempted, so the next load resumes that run, and once it settles auto mode carries on with the plans that remain, as if it had never been interrupted. The instance that was unloaded tells the conversation `Makina auto mode was interrupted by a host plugin reload …` instead of `finished`; when no resume request could be recorded or read, that notice says to run `/makina-implement` again. A plan whose start is refused, such as one whose role model is unavailable, is reported with its cause as `Makina auto mode could not start <plan>: …` before the mode goes on to the next plan. With no plan to run it is refused with `No unfinished plan is waiting to be implemented; nothing was started.` The main chat can still call the `implement` tool (`mcp__plugin_makina_makina__implement`). **On OpenCode** a named plan runs the same way, without a model turn: the target is checked read-only (a target that cannot be loaded is refused and starts nothing, as on Claude Code), the command says `Implementing <plan>; /makina-stop-plan <n> stops it.` at once and returns, and the start settles in the background under the plugin's lifetime: when it settles without a run (the plan is refused at admission, was delivered, or goes to an automatic repair) its own text follows as a second notice, a start that throws is told as `Makina implementation refused: <reason>` and logged, and a plugin unload starts nothing and says so. The `implement` tool stays for the main chat to call. The host drives each ready task's stages itself, up to `concurrency`, through developer, reviewer and architect subagents titled with their role and task ID, without plan slugs; each stage and task result reaches the conversation as a milestone. The verified final report is delivered to the conversation when the run settles, so a tool-call or session interruption does not discard the run; a run that fails is first repaired automatically and resumed (see "Automatic repair" below), so only a stop or a fatal disk, memory or file-system fault ends it unfinished. A bare `/makina-implement` starts the same auto mode, without a model turn: it resumes the plans whose run stopped, failed or was interrupted, then implements the plans that are left, one after another, until no unfinished plan is left, and answers with one notice naming the mode; a plan whose start is refused, such as one whose role model is unavailable, is reported in the conversation with its cause as `Makina auto mode could not start <plan>: …` before the mode goes on to the next plan, except that a plan whose automatic repair the provider rejected permanently ends the mode. Every review is independent; the host retains gates, retry caps, serialized landings, and the final plan gates. The dashboard supports stopping and resuming. The plan must resolve to a published `docs/plans/NNNN-slug` record; any other directory in the checkout is refused before a lock, branch, or model turn. |
| `/makina-watch`, `/makina-watch stop`, `/makina-watch status` | Continuous mode, on both hosts and without a model turn: `/makina-watch` starts the watch of this repository, which implements the plans that are ready, follows every request in review to its merge and takes new work from the configured source, pass after pass, until it is stopped; `stop` ends it at once (when the watch's lock cannot be verified, because it holds no owner or its guard stays held, `stop` still requests a stop in case a watch runs and says so with the cause, and a start is refused with that cause) and `status` says what it is doing. A bare `/makina-implement` is refused the same way while a watch's lock cannot be verified (`a watch may be running for this repository, and its lock cannot be verified: ...`), and `/makina-implement <item>` and `/makina-watch` name an auto mode whose lock cannot be verified in the same form (`auto mode may be running for this repository, and its lock cannot be verified: ...`). It answers in the conversation that ran it, and any other argument is refused with the usage. The main chat's model starts, stops and inspects the same watch through the `watch` tool, which also saves the source you describe in words ("watch project ABC, label makina") as the `[source]` table. See [Continuous mode](#continuous-mode). |
| `/makina-stop` | **TUI only on OpenCode**: lists every relevant running session — the current conversation's sessions plus the sessions of live factory runs in this repository — asks for confirmation naming up to 20 of them and counting any others, reads them again once you confirm, then interrupts all of them immediately, including a session or run that started while the confirmation was open, through the host cancellation API; it also requests stops for those runs, including failed runs under automatic repair, so they record a stopped run instead of failing or being repaired again, for a repair that holds no run, and for any plan approval proving in the background so it lands nothing. It also ends auto mode and the watch of this repository, each named in the confirmation: a stopped mode starts no further plan, and the watch does not resume. Unrelated sessions and their subagents are excluded. No model turn is started. On Claude Code, a bare `/makina-stop` in an interactive session asks in a dialog first (its `Stop runs ✓` choice or Cancel; only the picked confirm choice stops, so typed text never does, and cancelling requests no stop and aborts nothing), and otherwise runs only with `--yes`. |
| `/makina-retry-task <plan> <task>` | On both hosts as a typed command, without a model turn, and in the same words; the dashboard pane's `retry` button on a failed task (Claude Code) the dashboard's `t` key on a selected failed task and a press on the run panel's `retry` line (OpenCode) do the same after their confirmation. The confirmation shows how many runnable tasks currently failed and explains both outcomes, since a live run may end before the command arrives. A usage line is printed for any other argument count. While the plan's run is live and still claiming tasks, the failed task joins its queue again at once and retries with a fresh budget, keeping its failure history, the defect classes its review has not closed and any architect takeover (`Retrying <task> of <plan> in its live run with a fresh budget.`); with no run live, the host checks the selected task before resuming the plan. Other eligible failed tasks can retry too. The host allows two retries of the same failure and five per task across repairs. A saved task branch that gains a landed prerequisite starts a new retry history. The dashboard omits a retry when the budget is known to be spent and points to `/makina-repair <plan>`. When eligibility depends on the saved branch, the command checks it on request. If spent retries block every task whose prerequisites have landed, Now directs you to repair. Resume remains available for independent ready work or when the saved branch may qualify for a fresh budget. A task the run does not know, one that has not failed, one whose checkout the host left as it found it (`Task <task> of <plan> was not retried: <why, with the checkout and the commands that return it>`; the live run goes on as it was, and the retry is taken once that checkout is clean at its recorded commit), and a run that holds its lock but can no longer take a task back (it is stopping, under automatic repair or past its task stage) are refused, retrying nothing. |
| `/makina-stop-plan <plan>` | Requests an immediate stop for one specific Makina run, the automatic repair of its failure, or a repair you started on the plan with `/makina-repair`, without a dialog: the host requests the stop, interrupts active work, and preserves landed work. A repair that holds no run, of an unapproved planning batch or one that names no plan, is stopped by the name its `stop` button uses (`repair-<id>`), and a batch repair also by `planning:<branch-slug>/<NNNN-slug>` or one of its plans. It also stops a plan approval under way, by its planning branch or `legacy/<draft>`, and, by the name its own `stop` button uses, a resume makina is about to make, the reading of an item before its watch begins, or auto mode, which then starts no further plan while a run it has under way goes on; the notice of work that ended is dismissed by the name its `dismiss` button uses. Pass the plan explicitly; use `/makina-stop` to stop every run, plan approval, auto mode and watch in the checkout: on OpenCode it asks for confirmation in a dialog, and on Claude Code it asks in a dialog in an interactive session and otherwise runs only with `--yes`. |
| `/makina-config` | **TUI only on OpenCode**: a short guided editor — base branch prompt, land strategy select, concurrency prompt — applied through the validated config editor. Zero model spend. On Claude Code it runs in this session without a model turn as `/makina-config [<setting> <value>]`; a bare `/makina-config` in an interactive session opens the focused `Makina settings` panel (Escape closes it): the base branch, land strategy and concurrency as text fields saved with Enter, the `[caps]` read-only (they change only in the settings file), and one picker per role model (architect, developer and reviewer) offering `inherit`, every `<alias>#<effort>` and the role's own current model. Each save runs the typed `/makina-config` or `/makina-model` and shows its answer, a refusal included, on the panel's message line; settings too long for the panel are refused there with a pointer to the typed commands. A surface without text fields or pickers shows the values and the typed commands instead, and a panel that cannot open leaves the bare command to print the settings. In other headless clients, ask the agent to change settings with the `makina_config` tool instead. |
| `/makina-model <role> <model#effort>` or `inherit` | **Claude Code only**: sets one role's model override directly, with `<role>` one of `architect`, `developer` or `reviewer`, validated as the picker validates it. `/makina-model orchestrator` is refused with `the host drives every stage itself, so the orchestrator role is retired and takes no model` and changes nothing. A bare `/makina-model` in an interactive session opens the `Makina settings` panel (see `/makina-config`) with the keyboard on the role pickers, where a pick saves that role's model. A non-interactive session prints the usage text. |
| `/makina-model` | **TUI only on OpenCode** (on Claude Code, a bare `/makina-model` opens the `Makina settings` panel above): a dialog listing every role (architect, developer and reviewer) with its selected model, or **Use main chat model** when it inherits. Picking a role opens the same model and variant selector as its `/makina-<role>-model` command; the dialog then reopens with that role focused, so several roles can be changed in one visit. **Done** or Escape closes it. Writes only the role picked, and never changes the main chat's model. |
| `/makina-architect-model` | **TUI only** (Claude Code: `/makina-model architect`): a searchable, provider-grouped model selector, followed by a variant selector when applicable; saves only `models.architect` in `.makina/factory.toml`, without changing the main chat's model or making model calls. Choose **Use main chat model** to remove the override; Escape at either selector cancels without writing. Uses OpenCode's documented `ui.dialog.select()` and model catalog APIs, not its private `/models` picker. |
| `/makina-developer-model` | **TUI only** (Claude Code: `/makina-model developer`): the same model/variant selector, saving only `models.developer`; supports cancellation and **Use main chat model** without changing other roles or the main chat. |
| `/makina-reviewer-model` | **TUI only** (Claude Code: `/makina-model reviewer`): the same model/variant selector, saving only `models.reviewer`; supports cancellation and **Use main chat model** without changing other roles or the main chat. |
| `/makina-model-reset` | On OpenCode (**TUI only**), asks in a confirmation dialog before clearing `[models]` overrides; on Claude Code, asks in a dialog first in an interactive session (dismissing it changes nothing) and otherwise runs in this session without a model turn and acts only with `--yes`. In both hosts, removes every role model override (`developer`, `reviewer`, `architect`) in one edit, so all roles inherit the main chat's selected model; preserves other settings and never changes the chat model. |
| `/makina-repair planning:<branch-slug>/<NNNN-slug>` | Repairs an unapproved planning batch in its own checkout, as approval proves it: every plan must validate, and a `PLAN.md` link to a `tasks/` packet that was never written fails the proof until the repair drops or writes it; an independent ACCEPT marks the repaired commit reviewed. One repair or approval works on a batch at a time: while the repair runs, `/makina-approve` of that batch and a second repair of it are refused. |
| `/makina-repair [scope] [-- instructions]` | Use `9` for one plan, `9,10` for a list, `9-12` for an inclusive range or `all` for every published plan with an unfinished saved run outside review. Put instructions after a separate `--`. For example, `/makina-repair 9 -- compare plan 10` targets only plan 9. Both hosts name the resolved targets. A bare command or unnumbered request keeps the unfinished-run default. In prose, use `NNNN-slug`, `docs/plans/<slug>`, `Plan 9` or `plans 9 and 10`. The forms `from plan 9`, `9+`, `9 and onwards` and `from 9` select published plans from 9 onward. Missing or ambiguous numbers, unclear numeric requests and `all` with no unfinished runs are refused. A live run or repair blocks a manual repair of that plan. A checkout only you can return blocks repair and the refusal gives the commands to return it. **Claude Code** starts the repair without a main-chat model turn and delivers the verified outcome as a summary. It serves `mcp__plugin_makina_makina__repair`. **OpenCode** preserves the request in the main conversation, whose model announces the repair, waits on `makina_repair_feedback` and relays the verified outcome. In both hosts an architect repairs and another architect reviews independently with read-only access. An unapproved planning batch is repaired by naming it as `planning:<branch-slug>/<NNNN-slug>` (for example `planning:minimal-theme-reviewed/0002-minimal-theme-workspace`): the repair runs in that batch's planning checkout, every plan of the batch must pass the same proofs approval requires, and an independent ACCEPT records the repaired commit as reviewed so `/makina-approve` can land it; a request cannot name a batch together with published plans. Missing implementation remains an explicit blocker, never fabricated completion; no implementation factory run is started. |

On Claude Code the plugin's commands `/makina-init`, `/makina-stop`, `/makina-stop-plan`, `/makina-config`, `/makina-model <role> <model#effort|inherit>`, `/makina-model-reset`, `/makina-approve`, `/makina`, `/makina-implement`, `/makina-repair`, `/makina-retry-task` and `/makina-watch` run in this session and print their result as text, without a model turn; `/makina-plan` admits its restating prompt to this chat. `/makina-plan`, `/makina-implement`, `/makina-repair` and `/makina-watch` need the main chat's session id and refuse, starting nothing, when Claude Code did not report one; `/makina-retry-task` needs it only when it resumes a run. In an interactive session, a `/makina-plan`, `/makina-implement` or `/makina-repair` that starts also opens the dashboard pane, and its start line stays the command's only output. A final report of a run, repair or planning is shown on the transcript line by line (up to 200 lines, the rest counted on its last line), with a toast of its first line, and starts no model turn, whichever way the work was started; a final report that arrives while a Makina command runs is shown after that command's reply. A role milestone is kept only for the dashboard pane's recent events, not the transcript, and a command notice is a toast and a recent event. An interactive session's bare `/makina` opens the dashboard pane instead, titled `Makina`, as the dashboard pane row above describes; it lists every plan, reading the list in pages of one 4096-character reply each, and when the rest of the pane would not fit one such reply, rows are left out and counted, the oldest run events first, then tasks and planning. The pane redraws when the engine reports something new, as its row above says. A non-interactive session, a pane the terminal is too narrow to draw, or a `/makina [page]` prints the text summary instead, which is the `/makina` text described here: a header that says whether a run is live (`makina: idle; no run is live; N plans.`, `makina: planning; no run is live; N plans.` while this conversation's planning works, or `makina: N runs live; ...`), then one line per plan with its status, run state, progress, run time, token spend, the cause of a stopped, failed or interrupted run or the request a run `in review` awaits, and any unreadable state. Under each block of work, and each waiting row, that offers a command, an indented line `  → /<command> <arguments>` names it (at most six such lines, so every page keeps room for its plans). Every page, including pages of tracker items, repeats the current state and any read failures. An idle checkout without plans, tracked work, a watch or read failures prints only `No Makina plans in this checkout yet.`. A plan title longer than 120 characters is shortened with an omission marker so every plan keeps its line. The summary reserves 2,200 of each reply’s 4,096 characters for current activity. A crowded header shortens block and failure lines. Changes to the header keep the same plan and tracker rows on each page when the rows themselves are unchanged. The summary splits long lists on whole lines, and each page repeats the header and ends with a footer naming the plans it shows and, when more follow, `run /makina N for the next page.` with N the next page number, so every plan appears on exactly one page and none is dropped. `/makina 2` shows the second page, a page the summary does not have is refused, and any other argument is refused with the usage line. A command's argument text has no length limit. Claude Code records a plugin command's name but not its arguments, so before a command does anything else, including any refusal, the plugin writes the command as you typed it on the transcript, `/name` and its whole argument text, one row per line and a line longer than 2000 characters continued on the next row, so nothing you send is lost. Control characters in a command's reply or refusal, whether they come from argument text or stored state, show as spaces, so each line stays on one line; a reply keeps its own line breaks. On Claude Code in an interactive session, a bare `/makina-stop` or `/makina-model-reset` first asks in a dialog, and cancelling it changes nothing; otherwise they act only with `--yes`, and without it they name what they would change. A confirmed `/makina-stop` that requests at least one stop also aborts the session's current turn; a stop that requests none (nothing running, or every request failed) is refused with its reason and aborts nothing. `/makina-init` sets up the folder, then asks you to restart Claude Code in the new folder, because a session cannot move itself. On Claude Code nothing is pinned under the prompt: Claude Code draws a plugin status as a pinned notice, so the plugin shows none and clears a line an earlier version pinned when the session starts. While a run is live, a progress band sits above the prompt with the run's plan, phase and task counts (for example `0001-add-widget · running · ████░░░░░░ 2/5`); it draws nothing when no run is live, names unreadable plan state beside its counts, and shows `makina: run progress could not be read` when it cannot be read. Each command result and notice also appears as a toast of at most 200 characters, cut at its end with `…`; each summary line on the transcript keeps up to 2000 characters, shortened with an omission marker. Routine mod failures, such as a dashboard pane or progress band that could not be refreshed, go to the debug log (`claude --debug`), not the transcript. A bare `/makina-config` or `/makina-model` in an interactive session opens the `Makina settings` panel the command table describes; a non-interactive session prints the settings or the usage text instead, and the typed forms run as before. The Claude Code plugin is tested against Claude Code 2.1.335.

On Claude Code the engine serves the core tools `plan`, `implement`, `repair`,
`watch`, `verify`, `validate_plan` and `config` as MCP tools named
`mcp__plugin_makina_makina__<name>` in the main session and in its role agents (with
`MAKINA_ROLE_RUNTIME=process`, below, a role process loads the engine as the server
`makina`, so it sees `mcp__makina__<name>`), plus one tool of the mod's own,
`host_hello`, which tells the mod where the engine server listens and which the
mod denies to every model. Its registered commands are
exactly `/makina-init`, `/makina-stop`, `/makina-stop-plan`, `/makina-config`,
`/makina-model`, `/makina-model-reset`, `/makina-approve`, `/makina`,
`/makina-plan`, `/makina-implement`, `/makina-repair`, `/makina-retry-task` and `/makina-watch`.

No agent files are installed anywhere: everything ships in the plugin.
Planning keeps the invoking model in its main-chat orchestrator role and uses
OpenCode's built-in `build` agent for its architect and packet-author children;
it never requires a project-defined `orchestrator` agent.

### Planning ownership and review hierarchy

Planning must settle implementability before publication, and repair must restore
the plan's implementability rather than merely align its records: all runnable
tasks need source-backed compatibility witnesses, explicit units and resource
bounds, and executable baseline `preflight_checks` in `PLAN.md` frontmatter.
`ARCHITECTURE.md` records them in `## Feasibility` with columns `task`,
`constraints and sources`, `compatibility witness`, and `preflight check`.
Independent review checks the substance against source; implementation runs the
approved witnesses before dispatch, and saved-run repair acceptance reruns them
independently. Approval does not rerun them: it lands the reviewed batch as reviewed.
These must run before future product code exists, not demand its implementation.
A read-only baseline proof may create ignored build artifacts but may not alter
tracked/untracked project files or HEAD; failure blocks readiness.

Baseline compatibility is only one part of readiness: `PLAN.md execution_checks`
must cover every pending task plus a separate `$integration` route, proving the
actual role, prerequisites, fresh-checkout setup and proof-runner path; task
groups must have the same role and identical `setup_checks`. The host seeds
approved static plan fixtures into disposable checkouts, runs architect-only
`actions` where authorized, then actual preparation and the execution probe,
uncached; independent reviewers audit all acceptance constraints against this
evidence. Planning runs these proofs before independent review;
implementation and repair refuse legacy plans without them and repair also reruns the real gates
of preserved structural failures, not merely a substitute prototype.
The architect owns the plan's `execution/` probes and fixtures; task/prerequisite
ownership bounds fixture targets and only private `.makina/lifecycle/` harness
paths are exempt. These are feasibility proofs, never product acceptance.
Task witnesses must declare required authoring `operations` (`edit`, `copy`,
`shell`): developers may only edit; lossless copying and shell work require an
architect and approved actions demonstrating the operation. Host-seeded files
do not prove a worker can create them. Independent planning/repair review must
audit these declarations against every packet step and real frozen artifacts.
Witnesses may declare `constraints: [{task, name, sources, checks}]` for every
represented pending task (and `$integration` for the joint route). Sources must
be committed regular files; checks exercise real API/policy/AST/boundary and
proof-runner constraints using baseline code or narrow samples, not checker
stubs. The host executes these proofs uncached after approved preparation in a
fresh checkout; it does not automatically run future task/full-product gates or
require the unfinished product as a fixture. Generic environment probes alone
cannot stand in for source-specific evidence. Legacy witnesses without this
field must explicitly match a declared acceptance command when present, opting
into that command only, not every future acceptance gate.

Structural parsing/`makina_validate_plan` is separate from readiness, so older
records can be read and recovered before their execution evidence is repaired.
The validator also reports, under readiness, every static refusal approval
applies (checks, gated tasks, feasibility, execution routes and witness
sources, verification and toolchains) without executing the proofs, so authors
can fix them before spending a full authoring/review pass.
Saved-run readiness verifies owned clean integration history, landing OIDs and
matching completion records, then excludes accepted tasks only in an in-memory
view and uses the pinned integration revision for fresh-checkout witnesses;
it never publishes those task completions onto the base or reauthors completed
work. Missing or contradictory evidence still blocks repair acceptance/resume.

Approval and implementation/repair admission also exercise the factory's read-only
plan-record preparation against the committed baseline, requiring every packet
and core document to be tracked; ordinary resumes refuse stale baselines,
unresolved Git operations and wrongly owned or dirty preserved checkouts.
Plan artifacts retain literal filenames, binary bytes and executable modes;
unchanged blobs are not reread and changed progress reads are serialized rather
than spawning an unbounded process per document.
Legacy draft witnesses run at their final publication path in a disposable,
committed checkout before publication, preserving the user's checkout and index
when a proof fails.

- The main chat owns preflight and user decisions; discovery owns the highest-level
  approach and decomposition, not task details.
- Each plan architect owns its agreed scope, architecture and task breakdown;
  separate reviewer-model workers fill in one task packet apiece, researching only
  the APIs and proofs necessary for that task.
- Independent plan-review architects check architecture/task alignment, coverage,
  ownership and proofs; only medium, high or critical correctness findings block.
  A review audits its whole scope and reports every blocking defect at once, one
  finding per cause naming every place it appears. Each correction pass carries
  the findings of all earlier rounds beside the latest ones, and its architect
  searches the whole plan for every other place a finding's claim appears, so a
  fix is never limited to the file a finding cites. A corrective review first
  checks that each earlier finding is fixed everywhere, then audits what the
  corrections changed, rather than repeating the audit.
  Review replies may wrap one JSON object in a code fence or prose; malformed,
  ambiguous or multiple payloads fail closed without discarding blocking findings.
  A reply with no blocking finding is an acceptance unless the reviewer rejects
  elsewhere in it. A decision field (`decision`, `verdict`, `approved`,
  `accepted`, or the reply's own `status`) must accept, as `true` or in a word
  such as ACCEPT, approved, ok, pass, LGTM or yes; any other value fails closed
  as a rejection that names no finding. In the words around the JSON, only a
  rejecting decision does that, and only where a decision stands: a line or
  sentence that is one ("REJECT", "Rejected.", "Not approved yet", "Changes
  requested: ...", "Status: rejected", "This plan is not ready."), a verdict,
  decision or final-answer line that holds one ("Verdict: needs work"), "I
  reject" or "I cannot approve", or a line that opens with a finding's severity,
  such as "High: no rollback step". A verdict line that rejects nothing
  ("Verdict: no blocking issues.") and what the words say about the plan ("the
  parser rejects unknown keys", "Critical: 0") are not read as a decision.
  Symbolic braces in explanatory prose are not extra JSON payloads; other format
  errors get one correction in the same reviewer session, without a new audit or
  consuming review iterations, and existing decisions/findings cannot be rewritten.
- The integration architect checks only scope coverage, boundaries, interfaces and
  cross-plan dependencies, trusting independently reviewed lower-level details unless
  it finds a concrete cross-boundary contradiction.
- The host owns branch/worktree creation, packet/document-scoped commits, structural
  validation, bounded review loops, cancellation, and exact-commit acceptance;
  model claims alone cannot mark a batch ready or approve it.
- Planning tools in other locations route admitted sessions to their owning host,
  preserving scoped authority and one concurrency budget; disposing that owner
  cancels its work and revokes bindings, while disposing an unrelated instance
  does not. Bound plan architects may request only `packet`, `retire` (remove an
  obsolete committed task packet through a host commit) and `checkpoint`; invalid
  actions or packet arguments rejected before dispatch can be corrected in the same
  session without aborting the batch or starting a worker. Admitted
  delegation failures still stop with their original cause instead of spending
  the structural-review budget, and missing packets retain the author's blocker.
  Packet files must also have a successful nested-author commit in the live run;
  absent directories and self-authored substitutes fail before review retries.
  Code Mode remains enabled as the plugin-tool transport, with nested calls still
  subject to their own role permissions. Discovery is idempotent within one
  invocation: a repeated `discover` returns the host-cached decomposition without
  spending another architect, and the host publishes discovery and authoring
  outcomes as activity milestones so a dropped Code Mode return cannot be mistaken
  for a failed factory. Every Code Mode role packet also
  tells the model to call a tool at the top level of its `execute` code: a tool
  called only inside a function the code never calls (an uncalled `main()`)
  runs nothing and returns `null`, and the model must correct that call rather
  than repeat it or poll files for its effect. The host also checks each role's
  `execute` result: when the code names a tool, runs none and returns no value,
  the result the role reads gains a note saying no tool ran and how to call it.
  Long plan, task, repair and feedback calls also publish
  periodic progress heartbeats; as running tool calls they already keep the
  invoking location loaded. A background implementation run holds a location
  anchor instead (see the auto-resume description below).
- `models.architect` selects discovery, plan owners and independent architect reviews;
  `models.reviewer` selects task-packet authors; unset roles inherit the main chat's
  selected model and variant, while the main chat keeps its own model.
- Pending batches reserve numeric plan IDs, and remain committed and inspectable on
  failure or cancellation; no reject command or automatic branch deletion exists.

Planning checkouts and host review records live under
`~/.local/state/makina/planning/<repo>-<hash>/` (respecting `XDG_STATE_HOME` when it names an absolute path; a relative value is ignored, as the XDG specification says).
Existing external drafts are never migrated or deleted by the new flow;
the `/makina` dashboard displays them alongside pending batches, and
`/makina-approve legacy/<N>` retains their publication behavior explicitly;
approval always targets a branch unless `legacy/` is explicitly requested.
The commit that publishes a legacy draft runs no Git hook of the repository.

### Implementation ownership

1. The host selects dependency-ready tasks, bounded by the configured
   `concurrency`. The invoking chat starts the run and stays free for steering;
   it drives nothing. Independent tasks can continue after a task fails its
   checks or review. If a worker throws an unexpected error, the host stops
   assigning work, interrupts the other workers and waits for cleanup before
   reporting the original error. Landed work stays on the plan branch.
2. For each task the host itself advances the stages: scripted setup, develop,
   the task's gates, independent review, landing and scripted teardown, with the
   retry, recovery and merge budgets described below. No model session stands
   between stages, so there is no coordinator that could end its turn, idle or be
   lost while a task is still open.
3. Each stage that needs a model gets one subagent for that stage's turn, a
   child of the invoking chat titled `Developer: NNNN-task-id`,
   `Reviewer: NNNN-task-id` or `Architect: NNNN-task-id`, without a plan slug,
   working in the task's isolated worktree. A failed developer reports its
   reasons, attempted approaches and specific failed checks, and the host hands
   every fresh retry the complete failure history.
4. Only a host-verified terminal outcome ends a task. A role turn has no time
   bound: it ends when the role reports, when its run or task is stopped, or when
   its session fails. While it runs, the host looks at the role's processes every
   30 seconds on Linux (elsewhere it never looks) and kills one that is deadlocked (every thread blocked on a lock only
   its own threads could release, and none of them running between two looks),
   appending the reason to that process's output and to the task's card, so a
   command that can never finish never holds the role.
5. When no task is left, the host runs the final plan gates and lands the plan.

Both hosts run exactly this drive, with the same checkpoint format, and a task's
stages reach the conversation as milestones. A settings file may still carry
`models.orchestrator` from when a coordinator model drove each task; the key
loads and is ignored (see [Factory config](#factory-config)).

A task's setup and teardown are named stages the host scripts, with
no model, and each host's run view shows them on the task's card. Setup checks
ownership, records the task's start, attaches its worktree, proves a reviewable
baseline, merges in any landed dependency a saved branch lacks, claims the task,
checks its contract drift and collects its instruction files. Teardown removes the
landed checkout, branch and build output. A failed setup step fails the run with
the task, step and cause (`task <id> setup: worktree: <cause>`), and the card says
the same. A failed teardown step is named on the card and logged, and never
changes the landing.

Packets may declare `role: architect` to assign implementation directly to the
architect model from the first attempt; omitted `role` means `developer`.
Bootstrap, first dependency/lockfile creation and native setup needing shell
authority belong to architects, not developer retries; assigned architects keep
ownership through bounded corrections while gates and fresh independent review
remain mandatory. Task `setup_checks` prepares that checkout before every named
proof (including worker/reviewer `makina_verify` requests); plan `setup_checks`
prepares the integration checkout. A preflight check that matches a plan
check by name and definition also runs that setup in its fresh checkout.
Tracker baselines use this shared check. A separate preflight check can run
before implementation creates the files needed for integration setup.
Checks in one sweep can reuse the last successful setup when the entire
sequence, declared inputs and environment still match. Switching from setup A
to B and back reruns A because B can replace its ignored output. Reusing an identical host proof
skips preparation and the gate command. Preparation may only
change ignored dependency/build output, not project files or Git state: initial
lock generation is architect implementation, while later worktrees can use an
approved frozen install without granting developers shell access or assuming
shared node_modules.

Before a developer's work counts as done, every gate it is accepted against
must pass: its own task checks and the configured task-scoped gates. The
repo-wide gates belong to the plan instead: they judge the combined plan tree
on the plan branch, once the plan is complete, and never run in one task's
worktree.
The developer sees its whole catalog through `makina_verify` and can run it in
order with `all: true`. This reports every applicable gate in one reply and
continues after ordinary command failures. Failures share a 6,000-character
diagnostic budget. A failed setup, timeout, termination or host violation stops
the sweep and the remaining rows name the check that stopped it. Cancellation
ends the call. An architect's broader integration checks are marked
`requestOnly` and run by name. When a developer
reports `COMPLETE`, the host runs the same sweep, and a failure goes back into the same developer conversation, which
keeps everything it already read, for an in-place correction
(`caps.gate_corrections`, default three) before it spends a fresh retry. A
session lost during that correction restarts the implementation in a fresh
session within the task's session recovery budget, and neither it nor a stop
counts as a correction. When comparing failures after a correction, the
host ignores recognizable runner timings and the temporary directory it
allocated for that command. A change in an assertion such as `received 2s`
to `received 25s` counts as a different failure. The displayed evidence
keeps the original output within the usual limits. Every
failure in that sweep is charged to the task: the task tier is the task's own
contract, so a gate that was already red before the task is a plan-level fact
the plan's repo-wide gates record at the plan tier, not a task finding. Proof
persistence is a cache: a state
home that cannot be read or written is recorded in the diagnostics log and never
fails a gate, and a host failure while running a role's catalog is returned to
the role as `ok: false`.

A developer does what its packet states and does not deliberate: a report of
`FAILED` (a plan blocker included), and on OpenCode a developer turn that spends
`caps.developer_steps` model steps (default 100) without reporting, is a failure
only an architect may judge, but the full architect takeover below is the
exception, not the next step. The host first asks one read-only architect, in
the task's checkout and on `models.architect`, a single question: does the
developer's own account hold a path a developer can still take? The architect
answers `VIABLE` with a concrete direction or `BLOCKED` with a source-backed
reason; it never implements, edits, approves or investigates. A viable answer
returns the task to a fresh developer that carries the direction in its failure
history; the retry spends the shared `caps.developer_retries` budget, and a task
gets at most two such consultations, kept across resumes and refreshed by an
explicit retry of the failed task. A `BLOCKED` answer, a consultation that
delivered no verdict (a failed session, a reply that is no verdict, a corrected
reply that finds a viable path its first reply did not itself give, a checkout it
changed and the host restored), no consultation left, or no developer retry left
to buy hands the task to the takeover with the architect's reason in its history;
a checkout the host cannot restore fails the task instead and is recorded on the
run: the host commits nothing in it, and the next run, or a retry of the task, is
refused with the checkout and the commands that return it until it is clean at
the commit the refusal names. When the consultation's session could not be
confirmed stopped, no retry in that run uses the checkout, whatever it holds; a
later run uses it once it is clean. A format correction may only restate the
consultation's answer: a corrected `VIABLE` stands only after a first reply that
itself stated VIABLE as a JSON verdict and named no other verdict. Failures the host
detects itself (repeated or deadline gate failures, exhausted review delivery) and
a conflict resolution's are never consulted. A turn the provider's content filter
blocked spends a developer retry like any other failure.
On Claude Code a developer turn has no step limit. A failed check
whose cause lies outside the developer's `touches` is not its to fix: it reports
`COMPLETE` and names the failure in its summary. Every task check must pass.
If the host requests a correction outside the developer's touches, the
developer reports `FAILED` so the host can escalate the blocker.
Host gate failures, review rejections, implementation turns with no valid
report and a turn the provider's content filter blocked (a fresh developer is a
different request that may pass) share one task retry
budget: `caps.developer_retries = 3` permits the initial implementation plus three
fresh developer retries, without resetting the count when an intermediate check
passes; each retry receives the complete accumulated reports and host evidence,
retained in the checkpoint across resumes.
Once exhausted, the host hands the task to an editable architect child on
`models.architect`, which must implement the task itself rather than offer advice
or redelegate; gates and a fresh independent reviewer still must accept its work.
An unsuccessful architect takeover returns to the same architect, never another
developer loop, for up to two correction passes after any failed attempt (an
invalid or failed report, a failed or provider-refused session, a gate failure,
timeout or identical repeat, or a review rejection, whatever its findings'
severity, or failed review delivery); an architect-owned task spends its
developer retries the same way; once those are spent the task fails with the
full failure history. A review rejection reaches the live architect in its own
conversation, with its context and its edits. The host judges a turn by the
checkout it left: reporting `COMPLETE` on work review already rejected under the
same approved contract never reaches gates or review again. From an architect
that is a dispute only the contract can decide, so the host puts it to a plan
amendment architect with the review's findings, within `caps.task_amendments`:
a requirement the review enforced that no approved check can prove, or that
contradicts another, is amended, and a requirement whose wording let the review
demand what the record does not require is reworded without changing what it
requires, and the same work is judged again under the
corrected contract, by reviewers told that the contract moved after the open
findings were raised and that a finding an amendment supersedes is retired.
That round is bounded like any later one: it judges the open findings, the
scopes they cite and whatever changed since the rejection, never a fresh sample
of code no round rejected. A file changed without a changed line (its mode, its
name, binary content, or an empty file added or removed) counts as changed, as
does the name a rename took a file from.
When the amendment architect leaves the contract as it stands, the review and
the architect still disagree, so the same work goes once to fresh gates and a
fresh review of the whole change, whose reviewers are told the findings are
disputed and shown that architect's report as a reading to check, never a
verdict; the same work rejected again fails the task without another amendment
architect (a developer's resubmission goes to the architect instead). An architect's `FAILED` report
that changed nothing, or a gate failure it left unchanged, fails the task at
once with `No further architect was started`, because another architect would
see the same checkout and the same evidence. A role reports
`blocker: plan` only when no implementation inside its touches meets every frozen
signature and the Done when, quoting the requirements that contradict; helpers,
constructors and encodings the contract leaves open are its own to decide, not a
blocker. A `blocker: plan` report is exempt, because an amendment changes the contract;
explicitly rerunning a failed task renews its budget while preserving the previous diagnostics.
A retry is counted when its task is claimed, so a retry whose setup is refused
spends none.
Task worktree registration shares the landing queue so Git never scans another
task's half-written worktree registration; model execution remains concurrent.
Task review combines all best common ancestors into a disposable virtual base,
including both accepted prerequisite history and published repairs after recovery;
it never picks the smallest diff or filters implementation changes to `touches`.
Only independently protected plan records and tool lockfiles are omitted, and
conflicting inherited implementation fails closed instead of choosing a base.
The reviewer receives the pinned snapshot/base provenance; no review calculation
moves a branch, index, checkout or checkpoint.
Native assistant/idle failure records retain their error type, HTTP status and
message rather than becoming “no assistant reply”; terminal turn failures and
permanent admission rejections are surfaced immediately, without observation
retry churn or automatic model/context-limit changes. A turn whose provider
connection failed (`provider.transport`, such as a DNS or connection reset after
the host's own retries) is not resubmitted in that conversation: like a lost
session, its stage restarts in a fresh role session within the task's session
recovery budget, so it never costs a developer, review or merge attempt.
A turn the provider refused for want of credit (`provider.quota`, HTTP 402,
which includes a request that would exceed the balance beside the requests still
in flight) is treated the same way after a wait of 240 times `agent_retry_backoff_ms` (two minutes at the
default 500 ms), at most five minutes, plus a random share of up to half so sessions refused together
do not return together, so other sessions' requests can settle first. A balance that stays
exhausted fails the task once its session recoveries are spent.
Uncertain transport errors
still use bounded idempotent admission/observation retries, and failures still
require bounded architect resolution plus independent acceptance.
Auto-compaction may remove the admitted request from effective context: the native
prompt hook tracks the exact request and any intervening admissions for each bound
role, preserving that evidence across observation/admission retries and clearing it
at role cleanup. Reply recovery requires a fresh completed compaction and exclusive
admission evidence; old replies, summary prose, tool-only continuations and another
user's turn cannot substitute for completion, and terminal failures still propagate.
When a compaction hides the request and no admission evidence proves the turn
either the role's or another user's, the host does not adopt the hidden reply or
restart the role: it asks the same session once, as a fresh visible request, for
that turn's final report and correlates the answer by that request; an observed
admission from anyone else still leaves the turn without a reply.
If a failed/stopped run has accepted every runnable task but an interrupted
integration architect left implementation edits, resume fingerprints those edits
without changing them during admission, then checkpoints them as **unaccepted**
under the run lock before the final plan gates run. Staged
versions remain in ancestry before working-tree edits are committed; binaries,
deletions, modes and untracked files are preserved. This never publishes task
completion on the base or skips final acceptance; dirty pending-task checkouts,
wrong ownership and active Git operations still fail closed. A lost fixer may
also leave an unauthorized edit under `docs/plans`; admission pins it with the
rest of the overlay, then the host restores those committed plan records under
the lock and preserves only the implementation remainder as unaccepted, so an
immutable requirement is never amended by recovery.
On resume, pending-task feasibility witnesses use the pinned accepted integration
history for their prerequisites, while the `$integration` feasibility witness uses
the pinned published approval baseline, where its baseline-only assumptions were
approved. The final plan gates still run against the
saved implementation, never the approval baseline or a prototype witness.
The preflight and these witnesses run in fresh checkouts of pinned commits, so
their result depends only on those commits, the plan as admitted, the settings
and the host environment, including the resolved programs for declared
toolchains and commands the proof runs. These include preflight checks,
pending-task and `$integration` witnesses, their actions, applicable
constraints and setup. Integration preparation still includes the setup of
every ungated task, even a completed one. A command used only for final
acceptance or a skipped witness cannot disable readiness reuse.
A start or resume whose inputs are all identical to
the plan's last passed readiness proof in the same host process reuses that
proof and logs `Readiness proof reused for <plan>`; this is how the resume that
follows an accepted repair skips the proof the repair's own acceptance just
ran. Any difference, a new commit included, proves readiness again; a failed
proof is never reused, and nothing is kept across a restart.
Each task is accepted by its own gates and independent review before it lands on
the plan branch, so the plan branch always holds only accepted work. After the last
task lands, the host runs the plan-tier gates once on the combined plan tree; no
task's own checks run again there, since each passed them before it landed. A
gate whose own command fails there is first corrected in the run: an architect
corrects the plan checkout (running the gate again until it passes whole, so a
gate that checks in layers is cleared in one correction), the host refuses a
correction that moved the branch, changed a plan record or changed nothing, a
fresh read-only reviewer judges the correction's diff, and only an accepted
correction is kept on the plan branch, where every plan gate runs again. A
rejected correction is discarded and its findings reach the next architect. A
correction whose run ended before its acceptance was recorded (the run stopped,
the host ended, or the host could not return the plan checkout) is discarded by
the next run or recovery before anything else is judged; when the plan branch
then holds anything but that one correction commit, the run is refused with the
commit to return the branch to, and nothing is changed. A run spends at most
`caps.gate_corrections` corrections, less one given back each time the plan tier
then passes on the corrected tree, and a repair gives them back. A correction a
stop ended spends none. A reviewer whose session was lost, or that gave no
verdict, judged nothing: a fresh reviewer judges the same correction, up to
three times. If makina cannot remove a discarded correction, or what its
reviewer changed, from the plan checkout, the run fails there: the checkout is
left as found and nothing more is committed in it. Only then does a
failure fail the plan closed, with nothing merged to the base branch. For a repository invariant that must already pass on a
partly implemented plan, set `after_landing = true` in its `[[gates]]` table.
Only these gates run after intermediate landings, with the same fixes and
correction budget. **Upgrading** from earlier versions, opt in any repository
invariants you want checked early. Leave checks that need later tasks at
their default. All plan gates still judge the completed tree. The host counts the entire landing sweep against `caps.plan_gate_seconds`,
including fixes, failure confirmation, architect corrections, review and reruns.
A sweep that exceeds the threshold finishes, then the host skips further
intermediate sweeps and still runs the final gates. While sweeps continue,
one sweep serves every landing since the last one began, so the plan branch is
corrected when a landing breaks it and later tasks fork from a tree that
passes. A failure a landing sweep leaves standing, or a sweep that itself fails,
never fails the run; it ends the run's landing sweeps and the final plan gates
judge the plan. There is
no integration review of the whole plan and no plan-record amendment at the plan level.
A developer's `FAILED` report, repeated/deadline task-gate failures and
exhausted or unusable review replies escalate directly to one architect without
spending more developer retries. The architect may resolve only within the
approved contract. When that architect itself reports that the approved plan
contract blocks the task, the factory escalates, up to `caps.task_amendments`
times per task (default three), to a
plan-amendment architect in the plan checkout. That architect judges whether the approved requirement is genuinely
contradictory, infeasible or erroneous, amends the record minimally, and records
each amendment's superseded requirement, contradiction, source-backed correction
and witness in `<plan>/AUTHORIZATION.md`. The host commits the amendment on the
plan branch and records it as the approved plan revision; an amended task
returns to its architect with the amended record merged into its branch (when
the branch shares source conflicts with tasks landed since it forked, only the
amended record is adopted and the landing resolves those conflicts), and
fresh gates and a fresh independent review judge the amended contract. The
amendment may not rename the plan, add, remove or rename a task, or change which
tasks are gated, since the running factory's records are keyed by that task set;
the architect is told so up front, and an amendment the host refuses as
unrecorded, unloadable or task-set changing (naming every affected task id), or
as leaving a tracked copy of an amended record file stale, is discarded and gets
one corrective turn in the same architect session. So is an amendment that
leaves a pending task past the junior-task bounds a resume is admitted against
(a body over 8000 characters, more than six touches, a touch that is not one
exact file), unless the approved task was already past that bound: the run would
go on, and its next resume would be refused until a repair shrank the task. A
landed task is held to no such bound, by admission or by `validate_plan`. The only edits allowed
outside the plan record are to such copies: tracked files whose approved content
equals a record file's, byte for byte or as the same JSON value for `.json`
files (for example a check manifest the project's gates read). Each copy must
still match one of its record files and keep its mode, and the host commits it
with the amendment; any other edit outside the record is discarded without a
corrective turn. A second
plan blocker on the same task, a protected-record finding after the campaign's
amendment escalations are spent, or an amendment still refused after that turn
fails the run with that evidence, and the run's automatic repair takes over. The plan owner may also authorize a broader correction through the repair
workflow, where the host records the exact authorization and aligns the saved
baseline. Implementation workers never edit a plan record directly: the host
discards any such edit and treats the turn as a reported plan blocker, so it
reaches the architect, or the one plan amendment, instead of a review. Review
delivery recovery still uses the pinned reviewer model in a fresh independent
session after host gates; architect self-approval and silent model substitution
remain prohibited.

Verification uses a stable, worktree-specific Cargo target cache under
`~/.cache/makina/build/`, shared only by that checkout's sequential roles and host
gates, never by sibling worktrees; every role and gate gets private `TMPDIR`
scratch space removed after execution, while build artifacts remain warm for
retries and reviews.
Gates and role shells also search the user's interactive login-shell `PATH`
(read once per host process, then followed by any host `PATH` entries it lacks),
so a host started as a background service still finds the tools a shell profile
adds, such as nvm's `npm`, Bun or Cargo; when that shell cannot be read, the host
`PATH` applies unchanged.
Native role shells receive these variables through OpenCode's supported tool
transform and `shell.create.before` hook, scoped to the executing session;
the plugin does not assume a native `session.environment` method exists, rewrite
commands or permission resources, or change unrelated sessions' environments.
Workers preserve those variables, wait for command completion instead of polling
with sleeps, and run required checks after their related edits rather than after
each small edit. A role's request to run a shell command in the background runs
it in the foreground instead (with no command timeout unless one was given), so
interrupting or stopping the role also stops the command: a background job would
outlive the interrupt and its completion notice would restart the stopped role.
On Claude Code a role's every shell command runs in the foreground with the Bash
tool's longest timeout, ten minutes, whatever the role asked for.
Task gates run with restored approved plan artifacts; changing those artifacts
invalidates the proof, and task reviewers cannot accept a checkout
they changed without fresh verification and independent review.
Landing also rechecks the accepted task snapshot and the original base branch
and commit. It preserves unrelated local edits and stops if the move would
overwrite your work.
Host gates stop at the first failure and default to a
one-hour execution deadline (override `timeout_ms` on a gate for longer proofs).
A timeout is an explicit blocker, not an automatic rerun with a larger budget;
an identical gate failure after one corrective pass escalates the task to its
architect (or spends a correction pass of an architect already implementing it);
a correction that a stop or a lost session ended is no corrective pass;
the plan's final gates still stop without waiving the required proof.
To tell whether a failure repeated, makina compares the command's captured
output before shortening it for display. Timestamps and elapsed times are
normalized, so a change to an earlier assertion counts even when the last
40 lines are identical.

Progress milestones remain visible, but use `steer` delivery with `resume: false`
to join the existing main-chat turn rather than queue separate model turns;
completion produces one framed final report, not an acknowledgement for each
milestone. The `makina_implement` tool returns after the run is admitted, so a
tool-call or session interruption cannot cancel it or discard landed work; the
final report is delivered through the invoking conversation when the run
settles. If the host deletes a bound role session (for example by removing the
invoking session's tree), or a role stays alive but exhausts the observation
retries without a terminal assistant reply, the factory treats that as a
recoverable host state rather than a task or review failure: it retires the
unusable conversation, starts a fresh role session under a live parent (or
parentless when the original parent is gone), and restarts the same stage or
review scope without consuming developer, gate or review budgets.
Restarts are bounded and checkpointed; a host that repeatedly deletes or
silences the run's sessions still fails closed with that cause named. Long
host-only phases report bounded synthetic milestones: baseline validation,
final plan gate start/progress/pass/fail, so the
conversation shows real work even while no review subagent exists yet.
Gate commands proceed while progress messages are in transit. Each sweep
keeps the latest waiting update, cancels outstanding progress on exit and
reports its outcome separately. The live view still shows each gate.
As soon as admission starts, the OpenCode footer replaces an earlier completed
run with the new plan and state, for example `0002-add-widget · starting`.
It names the cause if the lock cannot be verified. Once the run saves its
first checkpoint, the footer reads a lightweight activity snapshot and shows
task completion until every task lands, then the final plan gates, with a live estimate of the remaining wall-clock time. Stage and
scope names stay out of the footer; it shows `∞` instead of inventing a bound
when the total is unknown, the stage has stalled, or the estimate would exceed
six hours, and otherwise `estimating remaining` until the first unit of the
current scope completes. The estimate is recomputed from completed units, elapsed
work and time since the last completion on every poll. The footer also shows the
run's elapsed wall-clock time since it first started (frozen at its last save once
it stops) and, once any role turn has reported usage, the tokens the run's roles
spent. When another plan's checkpoint is unreadable, the OpenCode footer
keeps showing a confirmed live run and adds a warning naming the affected
plan and cause. Without a confirmed live run, the footer keeps the last progress it read and adds `state unreadable: <cause>` in the warning color, or shows `makina: run state unreadable: <cause>` when it has read none, since such a run may still be live.
If Git cannot resolve the checkout, the OpenCode footer and run panel show
the error and retry on their next active poll. Both cache a confirmed root,
so a session opened in a subdirectory reads progress from the whole checkout.
Outside a repository they use the session directory and check again on the
next poll, so they pick up a newly initialized repository.
On OpenCode, while no run is read but the view has a block of work, such as a reading or a plan that waits for your approval, the footer shows that block's band line in place of the bar, for example `#128 Usage chart · read · 0 of 4 sub-items read · 2 reading`; the look at the work is on its one timer, reading only makina's own records, never the tracker. A left click on the footer bar or band toggles the wide run panel (the run panel row above). The footer looks at the work at most once in four seconds also while it draws a run's bar, and the panel opens by itself by one rule at each look: when work starts and when work starts needing you, once for each reason (at the first look after start only work opens it, so an approval left by an earlier session does not reopen it at every start), with keyboard focus handed straight back to the prompt; a panel you closed stays closed until the reason changes, such as a run that was working failing. OpenCode closes a panel whenever you leave its session, such as into a subagent's session, so the panel opens again when you return to that session while its run is live, unless you closed it yourself before leaving. Work seen at rest is forgotten, so the next work opens the panel again, and it never replaces the dashboard or another panel that is open. Interactive `/makina-stop` is a kill
switch: it confirms the named running sessions (the current conversation's
sessions plus the sessions of live runs), reads them again once you confirm, then interrupts every one immediately, including a session or run that started while the confirmation was open, through the host
cancellation API, cancels in-flight gates and aborts prompts rather than
waiting for a scheduler boundary. The dashboard's s key shows a per-plan
confirmation and requests that plan's stop; the run then interrupts its
active work through the host immediately. Landed work is
preserved either way.
During a start or a feedback round, a stop cancels pending model lookups
and progress notices. Makina releases the admission and run locks and
reports where the stop came from.
Targeted `/makina-stop-plan <plan>` requests one run's stop without a dialog. A
tool-call or session interruption before the run is admitted still refuses.
The host can unload this server module without user action — an app restart,
an idle location-service eviction and reboot, or a live plugin reload. An active
background run cannot survive that module being torn down, so it is aborted,
its checkpoint is saved as stopped with `interrupted: plugin unloaded`, and a
gitignored automatic resume request is written beside the checkpoint; landed work and
the plan branch are preserved and no role or gate work is left orphaned. The
interrupted run then sends the invoking session one informational notice naming
the stop cause and progress, without manual-resume advice, instead of a final
report. The next plugin instance for the invoking conversation's location
reads that automatic resume request and resumes the saved run through the normal
preflight and lock, delivering the final report to the original invoking
session when it still exists. OpenCode unloads a location, and with it the
location's plugin instance and run, once it has gone
`experimental.location_idle_timeout` (60 minutes by default) without located
session activity, unless one of its sessions is executing; plugin title updates
and synthetic messages do not count. While a run is unsettled it therefore keeps
a visible `Makina run <plan> · …` child of the invoking session executing: the
host holds that child's single turn before any model request, so it never spends
tokens, and interrupts it when the run settles; the session is kept, as the parent
of the run's role sessions. That child is also
the run's live status (see [Watching a background run](#watching-a-background-run)). An anchor that stops early is replaced up to four starts; when none can
hold the location, the invoking conversation is told that the run may be
interrupted and resumed. Only the invoking conversation's location is anchored,
so instances loaded for other locations (such as a task worktree, removed once
its task lands) never adopt the run; when the invoking session was deleted, the
checkout root's work tree resumes it, from the repository root or any of its
subdirectories. Any other failure to read the invoking session keeps the automatic
resume request for the next load instead.

#### Watching a background run

On both hosts, **Up next** shows up to three candidates. Plans come first,
in plan-number order, followed by available tracker items in the order the
source supplies them. These candidates are selected before the dashboard
cuts its queue to 50 entries, so blocked records cannot hide available work.
“In the watch queue” means eligible. A pass takes at most one tracker step,
and a run, review or approval can take priority. While auto mode or a watch is on, or a watch is set to
resume, eligible resumes come before new starts. Their actions stay with the
original run. **Up next** skips plans the mode already tried, including
attempts carried across a reload. The plan list respects `source.title` and
a watch limited to one item. **Available to start manually** lists fresh
plans outside that selection, including plans the mode could not start.
A mode waits for competing runs or open requests when required.

Each host process shares dashboard listings across views and keeps the
16 most recently used tracker selections. It retains only keys, shortened
titles and links. Returning to an evicted selection requests a fresh listing.
The dashboard and watch share validated records of completed tracker
items. The cache keeps up to 16,384 completed items within a shared 16 MiB
budget for serialized records, including items with many sub-items.
Each scan checks file identities, sizes and timestamps again.
The watch reads active records afresh before taking action. Naming one
item directly still reads just that item’s record.
If an intake record is unreadable, the dashboard names the problem and
keeps verified records visible. It withholds items whose availability is
unknown from the queue and Up next until the records can be read again.

On both hosts, a planning session waiting for the chat and an automatic
approval waiting for the watch use the idle refresh interval when nothing
else is running. They open the panel and switch to active refresh when
work begins.

The Now view determines its status from all work before limiting the
display to eight blocks. It shows items needing your attention first,
then repairs, active work, requests in review and waiting work. Queued
approvals leave room for a running plan and its stop action.

The Now view reads scope and status for quiet plans. It also reads task
packets for proposals, unfinished runs and open task tabs. A refresh reports
read errors for the documents it uses. Open the full plan to see its remaining
documents and any errors reading them.
The OpenCode sidebar and Claude Code pane recheck both summary files
before reusing a completed plan, even when its text is too large for the
document cache. The dashboard reads up to 1 MiB per Markdown file. If a
file exceeds that limit, the dashboard names the file and its byte limit.
Shorten the file and refresh to retry. Each document must be a regular file.
Replace symbolic links with the documents themselves.
Both displays and the scheduler reuse parsed
dependencies while checking the current roll-up, dependency directories
and status records on each refresh. One directory listing identifies plans
with no local run state. New state triggers a fresh check on that refresh.
The OpenCode footer and Claude Code progress band can reuse completed plan
summaries for up to 30 seconds. They still check for new plans and run state
on each look. Progress scans keep the previous set of unchanged lock-free
directories available throughout the scan, even for histories larger than
the cache. Each poll still checks existing locks for live owners.
If a task packet cannot be read, the next poll retries it even
when the file appears unchanged. Opening the dashboard reads current records.
Claude Code’s plan index uses the progress line in `STATUS.md` for completed
plans and omits progress when that line is absent. While the rest of the
list stays unchanged, the pane updates live clocks, progress and token
counts without fetching the plan pages again. If those updates exceed
the reply limit, the pane reads the full list in pages.

Host work (gates, review batches, fix and landing passes) runs as plugin
subprocesses, which OpenCode's Shells panel cannot list: only a session's own
shell tool creates shell jobs there, and server plugins have no API to create
one. Makina therefore shows a run through what the app does render live, the
subagent sessions of the invoking chat, their titles and their executing
spinner:

- **The run session.** `Makina run <plan> · …` stays executing for the whole run
  and its title follows the run: `working` during task development, or the
  current host stage with its position, step, elapsed time and ETA, for example
  `Makina run 0011-… · gates 13/21 · flight-tests-proof · 18m 3s · ~5m
  remaining`. Makina requests a refresh every 30 seconds and when work changes.
  If OpenCode is slow to respond, each session skips intermediate title
  updates and shows the latest step on its next refresh.
- **One session per sweep.** Each gate sweep, review round, fix pass and
  landing gets its own executing child of the run session (so its end wakes no
  conversation's model), titled the same way while it runs. When the sweep ends, the session stops executing but is kept,
  and its transcript receives the sweep's step log: every step in order with
  its wall-clock time. A held session cannot show new messages while it
  executes (they would wait in its inbox), which is why the log is posted once
  the sweep ends. The sweep's outcome is in the run's next milestone in the
  invoking chat.

These sessions never send a model request, and like the run session their
executing turn also keeps the location loaded.

- **Role sessions under the run session.** Every developer, reviewer and
  architect session of a run is a child of its run session, not of the invoking
  chat. OpenCode tells a session of each child's completion, and that would wake
  the invoking chat's model once per role; the run session holds its one step,
  so those notices wait in its inbox and no model reads them. What one role did
  (its start, its report, a reviewer's verdict, its finish) is sent there too.
  The invoking chat receives only task-level milestones: each task's stages, one
  line per gate sweep (`Task <id>: 3 gates passed.` or the names of the gates
  that failed), landings, the final plan gates and the final report. When the
  run settles the run session stops executing and is kept, so every role's
  transcript stays under it; an anchor replaced mid-run is kept the same way.

Loads that find no automatic resume request leave saved runs alone without logging anything. When the request cannot be written, the stop
is reported as final with the manual `/makina-implement` command. When the
saved run is not resumed — its preflight refuses, resumption fails, or the
reload cap is reached — the invoking session receives a report naming the
actual cause and the manual `/makina-implement` command; a refused resume
keeps its automatic resume request, and its report says that the next load
retries it, with the reload attempts used; when that session
was deleted (ended, or from an earlier Claude Code session) the report goes to the
conversation the run was reloaded into, and a session lookup that fails for any
other reason keeps the saved run and its automatic resume request for the next load; a run lock that cannot be read defers the resume and keeps that request, as a lock still held does, and its notice says the lock could not be read and names the lock file to repair or remove, since no start of the plan gets past it; a malformed saved
checkpoint clears its automatic resume request instead of being retried on every load. A user
or dashboard stop never auto-resumes, even when an unload also leaves an automatic resume request:
only a checkpoint whose stop cause is exactly `interrupted: plugin unloaded`, optionally followed by a `; concurrent failure: …` suffix, qualifies; repeated host reloads are capped at three
attempts so a broken location cannot loop forever, but a run that kept working
for ten minutes before the next unload starts that budget afresh, so
independent reloads spread across a long run never exhaust it. Reload freely between runs
or during one: the run resumes instead of being silently lost.
A host process that ends abruptly (killed, crashed, or the OpenCode server
restarted) never runs that unload path, so its run keeps an active checkpoint
phase (`running`, `stopping` or `integrating`) and records no automatic resume.
The next `/makina-implement` of that plan detects it: once that start holds the
run lock, no live run can own the plan, so a checkpoint still in an active phase
is recorded as stopped with `interrupted: the host process ended before the run
settled` (logged as the previous run "was still integrating when its host
process ended") and then resumes like any stopped run, including integration
edits it left uncommitted in the integration checkout, which are preserved as
unaccepted history and proved again by the final plan gates.
A start refused because another run still holds the lock never rewrites that
run's phase.

**Automatic repair.** A run that settles failed — a task or integration budget
spent, a refused or exhausted plan amendment, a gate or review the run could not
close — is not reported as final. The host runs the same repair workflow as
`/makina-repair` itself, without the main chat: the host drives a repair
architect and a fresh independent review architect against the recorded blocker, under the plan owner's standing
authorization to correct a contradictory, infeasible or erroneous requirement
while preserving the plan's objective and safety constraints. Each correction is
recorded in the plan's `AUTHORIZATION.md`; a material scope or user-visible
behavior change is never authorized, so the repair picks the correction closest
to the plan's objective. Once the review is accepted and the host's continuation
proof passes, the run is admitted again with its plan and settings reloaded,
eligible failed tasks retry with fresh attempt budgets, with an architect if one had taken the
task over. A task branch carrying a
commit that changed the plan's `AUTHORIZATION.md` without reaching the plan branch
goes to an architect before any role runs, and that architect and the reviewer are
told which commits and files the approved contract does not authorize.
A run that failed only because a role turn failed in delivery (a turn deadline,
a failed compaction, or a provider failure that waiting can end; a reply cut at
the token limit, a reply the content filter blocked and a permanent rejection are
repaired instead) is first admitted again directly, without a
repair, since no plan correction addresses it; if it fails that way again right
after, it is repaired as above. If direct admission was refused and a repair
started the run, its next transient delivery failure still gets a direct resume.
When a repair's architect passes are spent without an accepted review and an
independent review rejected the repair with findings, the repair does not fail:
its outcome lists the latest reviewer findings as numbered questions, each with its
proposed fix, and asks you whether to apply it or answer differently. Its record
phase is `needs-answers`. Re-running `/makina-repair` with your answers added to the
request starts a fresh repair with a fresh architect budget. The automatic repair
cannot ask you during its own attempts, so it passes these questions to its next
attempt as an earlier outcome. A spent budget with no reviewer finding to ask about
(an architect report that keeps failing, or a host-side proof or snapshot failure)
fails the repair as before. A review that cannot be judged (a malformed reply, or a
reviewer that keeps failing its proofs) also ends the repair as failed once its
review budget is spent.
A repair that does not close, or a resume that is refused, is retried with the
growing history of earlier attempts after a delay that doubles from one minute
up to thirty minutes, and this repeats until the run settles any other way; only
the final settlement is reported. When attempts run out, the report separates
the original run failure from the latest repair error or refusal to resume.
For a permanent provider rejection, it asks you to resolve the provider
problem before retrying. The invoking conversation gets a notice for
each attempt, and the run view's repair card says `waits <duration> before attempt <N>`
while a delay lasts, so it never looks like work in progress; the location anchor
stays held throughout. A fatal host fault
(`EIO`, `ENOSPC`, `EDQUOT`, `EROFS` or `ENOMEM`) or an unreadable checkpoint
ends the run as failed instead. A task interrupted by a fatal host fault keeps
its retry budget. When the checkpoint records the fault,
reloading the plugin, auto mode and watch mode leave the plan for you.
Resolve the system problem, then run `/makina-implement <plan>` to resume
from saved work. A fatal fault during repair or readmission
also stops recovery immediately. The report names the system error and the
command to run after you resolve it. `/makina-stop-plan`, the dashboard stop and the
`/makina-stop` kill switch reach a run under repair through its self-repair lock
and end the repair, reporting the failure and the stop. They reach a repair you
started with `/makina-repair` through the repair lock it holds on each published
plan it repairs, from its admission until it ends: the repair interrupts its roles and
reports that it stopped, and removes the stop marker it consumed, so a stop of a
repair never stops the next run or repair of the plan, and a stop marker an earlier
run left there is not a stop of the repair. The Now view shows a stop button on the
block of a repair you started while it is live. The dashboard shows the plan
as repairing. Until you finish that repair, Makina refuses competing starts
and repairs, and the watch waits without counting an attempt. Stopping also cancels
pending recovery notices and admission checks for a resumed run. An automatic repair steps
aside only for a live process its lock names; a repair lock that names no owner
stops the repair with `the lock <path> holds no owner; remove it if no makina
process is at work on it`. If a named start cannot verify the automatic
repair lock, it refuses to start and reports the cause. The dashboard shows
`lock unverified`. Check whether another session owns the repair before
acting on the refusal. A plugin unload during a
repair leaves an automatic resume request, and the next plugin instance for the
invoking conversation's location continues the repair rather than rerunning the
failed run. Reloading during repair or during the run it resumed preserves
the number of repairs spent, the fewest unfinished tasks seen, the history of
blockers and the reload count. An unreadable repair budget stops automatic
resumption and the error names the file to inspect. If makina cannot clear the
resume marker, it reports the cause and releases the lock without starting a
repair. Once you resolve the cause, reload the plugin to retry.
Any other failed run that no makina instance is repairing — one that failed
while its host was closed, or before automatic repair existed — is adopted the
same way when makina next loads for that conversation's location, unless a stop
ended its earlier repair or host reloads interrupted that repair three times: then its
automatic resume is skipped with a notice and its stop marker is written, so no later load
repairs it again until you run `/makina-implement` or `/makina-repair`.
A start refused for a defect of the plan itself — a task outside the
junior-task bounds, a reserved task id, a missing feasibility row, proof or
execution witness, or a failing preflight or witness — is repaired the same way
instead of being reported as refused: `makina_implement` returns that it is
repairing the plan, the refusal is the blocker the repair removes, and the run
starts once the repair is accepted, delivering its final report as usual. A
refusal the user must resolve (outside Git, the wrong branch, uncommitted
plan records, an unfinished dependency plan or an unavailable model) is still reported at once.
A stop during that repair reports the refusal and the stop, and a plugin unload
before any run was saved asks for `/makina-implement` again.

`/makina-config` runs from the plugin's TUI entry (`packages/opencode/tui.ts`, loaded via
`tui.ts` beside `index.ts`): a base branch prompt, a land strategy select,
and a concurrency prompt, applied through the same fail-closed validation
the factory uses. Escape anywhere cancels with nothing written.

On OpenCode, `/makina-repair` is a server command that admits the repair at once
and announces that the main chat will update the user from the independently
reviewed outcome; the main chat awaits `makina_repair_feedback` instead of doing
the repair itself.
As with a task's stages, the host drives the repair itself: an architect
investigates and repairs, then a
fresh read-only architect independently checks the targeted plans, landing and
dependency evidence, original refusal, and relevant executable proofs.
A COMPLETE worker report is not acceptance: the host requires an ACCEPT with
zero findings, named target plans, successful proof records, and an unchanged
review snapshot; malformed, contradictory, stale, or mutating reviews fail closed.
Reports may include prose around one JSON payload, fenced or unfenced; multiple payloads are
ambiguous and rejected, and review decisions and proofs must share that payload.
Invalid reports receive one format-only correction in the same worker session,
without restarting the audit or consuming another repair pass; persistent format
errors stop with an explicit blocker rather than commissioning new repair architects.
Corrections cannot rewrite recorded findings, targets or command results, or relabel
a failed proof; a negative proof must declare `expectedExitCode` as a JSON field.
The host's own stage determines the next role: a rejected repair stays in
`architect`, not `review`.
Repair aims to make implementation safe to continue, not merely fix a document:
before accepting any targeted plan, including a plan refused before a saved run
exists, the host reruns the same repository admission checks as implementation:
available configured role models, configured base branch, committed plan records,
completed dependencies, executable proof authority and baseline feasibility
witnesses; missing targets fail closed. A targeted plan whose only unmet
requirement is dependencies that are readable, consistent and not yet completed
is reported as deferred evidence and proved at its own admission, since its
baseline cannot exist before those dependencies land; missing, unreadable or
inconsistent dependencies still refuse the repair.
For a targeted saved run, the host also independently verifies its current
baseline, owned clean checkouts, preserved accepted task work, and plan records.
It also verifies every pending packet's feasibility, including unstarted tasks,
and executes the plan's approved baseline witnesses; a consistent checkpoint or
an ACCEPT with only lifecycle proofs cannot hide an impossible acceptance contract.
All saved failed tasks' real gates are replayed in isolation, not only failures
whose first line happens to carry a plan-blocker label.
Authorized stopped-run repair may correct a demonstrably erroneous derived bound
while preserving user intent and documenting the contradiction, units and proof;
material behavior/scope changes still require explicit user approval.
A repair architect changes no host configuration either: a pass whose commits do
is rejected, as [Host configuration](#host-configuration) says.
The automatic repair also covers a plan whose tasks cannot reach one of its own
approved bounds, such as a proof that fails because the shipped code no longer
meets a bound it met before and no pending task delivers the fix: it adds a
non-gated implementation task for that work and a dependency of the blocked task
on it, keeping the bound, every proof and every existing dependency, and records
the addition in `AUTHORIZATION.md`. It does not stop at a user decision or raise
the bound. The blocked task's gates cannot pass before that work lands, so the
repair's blocker replay defers a failed task that waits for a task that has not
landed, naming what it waits for, and the resume runs its gates on a tree that
carries the work. A dependency that is gated or absent from the plan is never
waited for, and its failed task is replayed as before.
An unresolved continuation failure returns to the repair architect rather than
being hidden behind a successful partial edit; user feedback explains whether
implementation can continue without asking the user to manage internal run state.
Replay judges the failed task's saved branch, so a correction that changes what
the task's own proof states is committed there by the repair, exactly that change.
Before an automatic repair starts, the host settles what the failed run left in
its checkouts, as a start does. When that leaves something only you can clear (a
task checkout the host left as it found it that is not yet clean at its recorded
commit, a plan branch that holds more than the recorded correction or fix, or a
plan checkout the host could not return), no repair is started and no role runs:
the report ends `Automatic repair stopped: a repair cannot clear this, so none
was started: <the refusal>`, with the checkout and the commands that return it,
and the run waits for you. When you start the plan again while an automatic
repair is about to begin, the repair yields to your run: it stops nothing and
starts no role. A task checkout marked with a session the host could not confirm
stopped is never cleared by an automatic repair; a start you make clears it once
the checkout is clean.
After three repairs that leave the run no closer to done, the host stops repairing
that run and reports the blocker, how many of its latest failures stopped on
that same blocker, and the two commands that continue it (`/makina-repair
<plan>` with what to change, or `/makina-implement <plan>` to run it again as
it is). The Now view shows the latest repair blocker and the number of
judged repairs when available, even if the start failed before the first
checkpoint. A fresh watch and bare `/makina-implement` skip that plan
until you start it by name or a manual repair is accepted.

Closer to done means
fewer unfinished tasks than any earlier failure of the run left: a task a repair
added and the run then landed does not count, so a final plan gate that fails
again after each repair is repaired at most three times, never in a circle.
A failure on a blocker no earlier failure of the run showed also refills the
budget, at most six times. For final gates, the host compares the failing
checks across both attempts. Changes to command scratch directories, timing
diagnostics, counts, line numbers or object IDs alone do not refill the budget.
The repair architect still sees the original bounded output. Older checkpoints
use the saved failure text until the next failed sweep.
A failed task's blocker is the task with the tree
and approved contract it failed on, not the wording of its failure: a repair
that changes neither leaves the same blocker and spends the budget, and a
retry of that task is refused once the same work under the same contract has
been retried twice, or once the task has been retried five times in all. A
failed task that waits for work a repair added is retried only after that work
lands, on a tree no failure of it judged: its earlier retries never refuse the
repair, and they stop counting when its retry starts.
A repair is lost, and does not count, when one of its role turns fails in
delivery in a way that waiting can end: a provider outage or overload (a 5xx
status, a timeout or a rate limit), a lost provider connection, a turn
deadline, a failed compaction, a session the host lost, a turn that brought no
reply, or host requests that kept failing through their retries. A repair
counts when waiting cannot change what ended it: a reply the provider cut at
its output token limit, a reply its content filter blocked, or a request the
provider rejects permanently (an invalid request or any other 4xx status but a
timeout or rate limit, such as an exhausted credit balance, which a turn first
waits on before it gives up). A repair that a stop or an unload ended does not
count either.
Both Claude Code role agents and role processes use the provider's recorded
HTTP status for this decision. A 402 or 404 spends a repair. A 408, 429 or
5xx leaves the budget unchanged. A number in a reply alone cannot establish
the status.
An automatic repair repairs exactly the plan whose run failed: the blocker it
quotes (reviewer and provider text included) is never read for plan names or
numbers, so words such as `lines 121 onward` in it can neither refuse the repair
nor widen its scope.
Findings and failed approaches return to a fresh repair architect.
Every repair still requires a fresh independent review architect and is bounded by
`integration_review_iterations`; an unclosed repair reports a concrete blocker,
never a fabricated success or an endless retry loop.
A repair architect whose turn ends with no report at all continues its repair once
in the same session; a report with any status other than `COMPLETE` or `FAILED`
(such as `blocked`) is corrected to `FAILED` and returns to a fresh architect, while
a report still malformed after its single format correction ends the repair.
A report complete in every field that says `COMPLETE` while it names a reason or
anything still failing needs no correction: it is read as the failed attempt it
describes, and its evidence returns to a fresh architect.
A repair role session that is lost, stays silent or loses its provider
connection restarts its stage in a fresh session without spending a pass, up to
three restarts per repair.
Both repair and review use
`models.architect` (or the main chat's selected model), with the same `build`
agent used by implementation roles and no substitution; developer/reviewer
overrides are not used for repair.
Repair architects keep shell diagnostics, all configured gates and edit
authority, but the host denies subagent delegation, the host tools that reach
past their own session (a session move, a scheduled prompt, a new worktree, a generated image, the terminal UI's terminal tools), and
nested `makina_implement`, `makina_plan` and `makina_repair_feedback` runs; only `makina_repair` stays allowed for the locked
recovery path. Repair review architects keep shell diagnostics and gates, but
edits, subagent delegation, the same host tools, nested lifecycle tools and
`makina_config` settings changes are denied up front, and host snapshots still
reject any mutation (for example via shell) before acceptance.
Original requests and attachments remain visible in the main conversation and
reach the repair's workers.
The command returns after admission, not after repair;
cancellation, admission failure, and plugin unload stop the repair's
workers and dispose scratch space while retaining their transcripts.
Duplicate requests in one conversation cannot spawn competing repair workflows.
The protocol covers legacy `SCOPE.md` plans, missing stop or resume requests, stale task progress,
real landing OIDs (including squash evidence), and dependency-release rules,
without weakening approved requirements or manually changing factory state.
For a failed/stopped run whose saved baseline predates the published plan,
the agent uses `makina_repair({ plan: "4" })`: the host locks the run, validates
the current plan, verifies task landings on the owned integration branch and clean owned checkouts,
and refuses recovery if base changes conflict with preserved implementation.
It backs up the checkpoint and checkout heads, refreshes the targeted plan's
records in integration and unfinished-task checkouts, and preserves unlanded
implementation through a conflict-checked three-way merge of base changes;
it updates the saved baseline without starting workers or marking
unfinished tasks done; accepted task statuses stay in the integration checkout,
even when the published base still correctly records those tasks as pending until
plan acceptance and landing; prior commits remain reachable through the recovery
commits, and retrying an interrupted recovery is safe.
A saved run whose recorded commits a Git history rewrite deleted from the repository
(its saved base, its approved amendment revision, or a done task's landing) is
re-anchored by the same recovery instead of being refused for a commit Git cannot
find: the base is pinned to the current head, a deleted task landing is re-derived
only from the integration branch's own `chore: land task <id>` merge whose task
record still carries the saved landing, and a deleted amendment revision is superseded
by the repaired published record in a host-driven repair only. A commit that still
exists but is no longer an ancestor is still refused, and so is any landing the
integration branch cannot prove; the pre-recovery checkpoint stays in the backup.
Unrelated user edits remain untouched; overlapping edits require guidance,
and verified document repairs are committed only on the current branch without including
unrelated staged files, creating branches, or automatically implementing.
This is model-driven work, not a zero-spend status rewrite; a genuinely unfinished
dependency is reported as still blocked even when its records are consistent.
After every repair pass that reports COMPLETE, the host runs this same recovery
itself for each targeted plan with a failed or stopped saved run, before the
independent review, so no repair attempt is spent re-pinning a saved baseline
its own commits advanced; when the repair changed the published plan record
after the run's in-run amendment, that reviewed record supersedes the amendment
instead of being refused as drift. The repair's own architect gets the same
answer when it runs the recovery through the repair tool during its pass; the
tool refuses such a record only for a caller that is not a repair's worker. The
published record counts as changed when it differs from the record at the run's
saved base, so a run that holds several in-run amendments and an untouched
published record recovers and resumes without a repair having to copy them
into it. Superseding never silently reverts the
amendment: a record file the amendment changed that the repair left as the saved
base had it is carried into the published record by the host itself, in one
commit on the base branch that holds only those files (each with the
amendment's requirements and the published record's own status fields) and
that the recovery report names. When the repair changed `AUTHORIZATION.md`
itself, the same commit appends each entry the amendment recorded there that
the repair's text lacks, so a carried requirement never stands in the published
record without its recorded basis. Only a file the amendment deleted is refused
by name, for the repair to settle. A recovery failure returns the repair to an
architect pass with the host's reason, before any reviewer starts.
When a repair of a plan is accepted, the host also lifts the stop marker an
exhausted automatic repair left on it, so a later load can adopt the run again;
a stop from the dashboard, `/makina-stop-plan` or `/makina-stop`, and any marker
while the plan's run, automatic repair or start is live, are never lifted.

`/makina` runs from the same TUI entry using the dashboard session panel
(`packages/opencode/src/tuiDashboard.tsx`); plan review has no separate full-page route or command.
Each refresh checks run locks, checkpoints, status and dependencies.
On timer refreshes, OpenCode reuses collapsed completed rows while both
summary files and run state remain unchanged. It checks them in full again
after 30 seconds, when you select or expand a plan, or on manual refresh.
Scheduling always reads its own snapshot. For a
published plan that has landed or has no run yet, the dashboard loads task
packets and other documents when you select the plan and keeps them up to date
while it stays selected or expanded. It shows any errors reading those files
when it loads them. Both dashboards and automatic scheduling skip plans marked
`completed` in `STATUS.md`, even in a fresh checkout without a run checkpoint.
Use ↑/↓ to browse the sidebar and →/← to expand/collapse plans; → on Timeline
focuses its workstream and task rows, where ↑/↓ navigates, →/← expands/collapses
workstreams, and → on a task opens its packet (← returns to the timeline).
From a task row, ← collapses and selects its workstream; another ← returns to
the sidebar (ungrouped tasks return directly); Escape or q closes the dashboard.
Select a failed task and press t to confirm a retry. The dashboard sends
`/makina-retry-task` to OpenCode. The session reports whether the live run took
the task back, the plan resumed, or the server refused the retry. Another t
for that task waits until its checkpoint changes or two minutes pass and
any session that queued the command is idle.
i runs or resumes the selected plan, s asks for confirmation and then stops that
plan's run immediately, r refreshes, and Tab switches between the sidebar and
details panes. Another i while that plan's run request is still being admitted
reports it instead of sending a second run, even after a TUI plugin reload.
Session creation, command delivery and dashboard refresh each have a 30-second
deadline. If creation times out, press i to try again. If delivery is uncertain,
check the session named in the notice before retrying. The dashboard holds
repeat requests for two minutes from dispatch and, for a queued run or resume,
while the receiving session is still busy. A repeat press names that session.
The dashboard never resends automatically.
For a pending request from an older plugin without a deadline, those two minutes
start at the first repeat press. A refresh timeout leaves the sent request intact.
The sidebar groups packets under **Tasks → Workstream → Task**, using **No workstream**
for ungrouped tasks, with plan documents alongside Tasks and Timeline.
Task statuses are shown as readable labels in both the sidebar and timeline,
including processing/review stages, which show only while the run's task pool is
working: a stopped run, an automatic repair or a start still being admitted shows its
unfinished tasks by their published status, never as running; ← on an already-collapsed
sidebar plan closes the dashboard. Each sidebar task also shows the wall-clock time it has taken since
its first start (to its landing or failure once settled, and only for runs that
recorded it) and the tokens its role sessions spent (input, output, reasoning and
cache, as the provider reported them, summed across retries and resumes). A plan's
line shows the run's elapsed time and total tokens, including the amendment roles, and the plan details break the total down by
token kind and, on OpenCode, by stage (`developer`, `architect`, `consultation`,
`reviewer` and `amendment`; a run saved while a coordinator model drove each task also lists its `orchestrator` spend),
each task's and the integration's stage tally being kept in its checkpoint beside its
total. A run that is not live is timed to its last checkpoint save, and
elapsed time includes any time a stopped run sat idle before it was resumed.

## Use

The server commands `/makina-plan`, `/makina-approve`, `/makina-implement`,
`/makina-stop-plan <plan>` and `/makina-repair` and the `makina_config` tool require the
session's directory to be a git repository: outside one they refuse before any
work or model spend. Each command's notice names `<dir> is not a git repository`
after its own prefix, for example `Makina plan authoring failed: refused: …`,
`Makina plan approval failed: refused: …`, `Makina implementation refused: …`,
`Makina auto mode refused: …`,
`Makina stop failed: refused: …` or `Makina repair handoff failed: refused: …`;
the `makina_config` tool returns `ok: false` with an error starting
`refused: <dir> is not a git repository`.
`/makina-config` and the role model pickers refuse outside a git repository with
an error toast instead, worded
`<dir> is not a git repository — the factory works inside git repositories only`;
settings live at the checkout root. `/makina-init` works outside Git, since it creates the repository.
`/makina` still opens its dashboard on the raw directory, and `/makina-stop` also
works outside Git but then only interrupts the running sessions, since there are
no repository runs to stop.

```text
/makina-plan add a retry budget to the HTTP client   # main-chat preflight → discovery → branch-based plan batch
/makina                                             # dashboard: expand a pending plan to review its files
/makina-approve plans/client-retries            # squash-merges reviewed plans to configured base_branch
/makina-implement docs/plans/0012-retry-budget
/makina-implement 12
/makina-implement 335                                       # with a tracker as the source: tracker item #335, end to end
/makina-implement                                           # auto mode: resume the stopped runs, then implement the rest
/makina-watch                                               # continuous mode: the same, without an end, plus requests in review and tracker items
/makina-repair                                        # host-driven repair + independent review, feedback here
/makina-repair check why 0018-retry-metrics is blocked by 0012-retry-budget; inspect Git history and run the relevant task proofs
```

If `docs/plans` cannot be listed, `/makina-implement` in auto mode reports
the cause and starts no further plan. If it cannot check what remains at the
end, its report says so. The watch reports the listing error and waits for its
next pass before looking for plans or taking tracker work again.

### Your checkout while makina works

makina builds everything in checkouts of its own, so uncommitted changes in
your checkout never hold it back. Approving a plan, starting or resuming a run,
landing a finished plan, delivering it and following a merged request all work
while you have edits, staged changes and untracked files there. makina never
commits, stages, unstages, stashes or discards a change of yours. Cleanup removes only
the worktree registration for the checkout makina owns. An unrelated missing
worktree keeps its registration and staged changes. Recovery instructions for
a missing planning or task checkout target that checkout alone.

- Your checkout must be on the configured base branch.
- The plan records under `docs/plans` must be committed in it. makina reads a
  plan from your working tree and runs it from the commit, so the two must
  agree; a refusal names the paths. No other file of yours is looked at.
- When makina moves your base branch (an approved plan, a landed plan, a merged
  request), it builds the commit in a checkout of its own and fast-forwards
  yours to it. Makina checks the branch and commit IDs even when Git runs
  quietly. Git carries your changes across the move, staged ones and
  untracked files included. A fast-forward also stops before overwriting a
  local file or directory that Git ignores.
- When that commit changes a file that holds an uncommitted change of yours,
  nothing moves and the refusal names the files: commit, stash or move them,
  then run the command again. A finished run that could not land keeps its
  plan branch and lands when you start the plan again.
- If you switch branches after a move, makina checks the named base branch
  and leaves your new checkout alone. It undoes an unexpected move only
  when the checkout and branch still record that exact operation. If it
  cannot verify the move, it reports what it found so you can inspect the
  branch before continuing.
- A run starts from the commit your base branch is at. What you have not
  committed is not part of it.

Before approval, plan files and incremental worker commits already exist on the
dedicated planning branch, but the invoking checkout and configured base branch
remain unchanged; only explicit `/makina-approve` lands the reviewed batch,
always by squash regardless of the implementation factory's `land_strategy`.

The plan directory follows the Makina authoring contract
(`PLAN.md` with frontmatter `objective`, `depends_on`, `status`, `checks`, `toolchains`, the plan-level
scope below it, `ARCHITECTURE.md` with `## Invariants` / `## State` /
`## Untrusted inputs`, `STATUS.md`, and `tasks/WWSS-*.md` with frontmatter
`id`, `title`, `workstream` (a quoted four-digit string such as `"0100"`), `kind`,
`depends_on`, `gated: false`, `touches`, `status`, `merged_as` (also
`preflight_checks`, `setup_checks` and `execution_checks` in `PLAN.md`; `role`,
`checks` and `setup_checks` in a task), ordered
`**Steps:**`, and exactly one falsifiable
`- **Done when:**`). A task's `touches` name no host configuration (`.opencode`,
`opencode.json`, `opencode.jsonc`, `.claude`, `.agents`, `.mcp.json` or
`.worktreeinclude`, or anything under a directory of one of those names, at any
depth and whatever its case): OpenCode or Claude Code loads settings, programs
or code from those, so no factory role changes them and a person does.
`AGENTS.md` and `CLAUDE.md` are not host configuration. Plan validation and a
start's admission refuse such a touch in a task that is not yet done, and a plan
amendment refuses one it would add to a pending task; admission's refusal reads
`pending tasks touch host configuration: ...; take those paths out of the
tasks, since a person makes those changes`, and see [Role
confinement](#role-confinement) for what the host does about the change
itself. Historical monolithic task-list plans are refused, not
executed. Authored plans must contain only unattended factory implementation:
the contract forbids gated tasks, work assigned to an external owner, human
verifier/validator or approval step, and verification/validation-only packets;
planning completion and approval refuse any `gated: true` task, as they refuse
all-gated plans. The `makina_validate_plan` tool returns every independent authoring
issue at once: layout, frontmatter, the task DAG, architecture declarations,
invariant closure (every INV id proved by some task; no task citing an
undeclared one), and intern grain (one owner per file, at most six steps, no
whole-tree globs on construction tasks, no compound package-proof Done whens,
duplicate ids, cycles, all-gated plans). It additionally reports, under
`readiness`, every static refusal approval gives a plan whatever its progress:
missing plan or task `checks`, a gated task, missing `preflight_checks` or
`## Feasibility` rows, the execution route, verification authority, toolchains
that do not resolve on the login `PATH`, and every execution witness source or
fixture that is absent or not a regular file at the baseline revision, without
executing those proofs. Only the new-plan state checks (todo statuses,
`STATUS.md` `status: todo`) are approval's alone.

**Task breakdown and review.** The planner and independent plan reviewers require
junior-friendly packets, each achieving exactly one outcome with its own proof
and explicit implementation instructions; implementation and tests for that
same outcome stay together. They maximize independently runnable tasks through
disjoint file ownership and genuine prerequisites only, rejecting bundled goals,
unresolved design decisions, unnecessary dependencies, and missed safe parallelism.
Task count, fan-out, and wave width have no planner-imposed cap: configured
`concurrency` limits execution only, not the task breakdown.

**Plan-level dependencies.** `PLAN.md`'s `depends_on` names the sibling plans
(under `docs/plans/`) a plan cannot start before; `/makina-implement` refuses
the run until every one is completed. Completion is a plan-level status
recorded in two places — the plan's own `STATUS.md` frontmatter (`status:
completed`) and its row in `docs/plans/STATUS.md` — and the two must agree: an
unaligned pair refuses the dependent run rather than guessing. The factory
writes both at landing, so a landed plan releases the plans that depend on it.
Plan dependencies are authoring-time facts: the validator checks their shape,
never their existence, and approval is not gated on them.

**Load and gate slots.** The tasks that run at once follow the machine's load,
not only the configured `concurrency`. The run samples the machine's load
average, available memory and swap usage every 30 seconds while scheduling.
It halves the task limit when available memory falls below 10% or the one-minute
load exceeds 1.5 per processor. The minimum is one task. When swap usage reaches
80%, the memory threshold rises to 20% and growth waits for at least 25%
available memory while swap usage stays high. An idle machine (one- and
five-minute loads both below 0.75 per processor) gains two workers per sample
up to `concurrency` when memory permits. Running tasks keep their slots.
The log records the measurements behind each limit change. In the Now view,
the next ready task shows the current limit, configured maximum and reason
for the wait.

Task and plan gates, the verify tool and preparation commands share one
process-wide limit (`gate_slots`). When runs or proofs overlap, the smallest
active limit applies. A lower limit lets running commands finish and queues
new ones. When the stricter work ends, waiting commands take the freed slots
in request order, even when a queue notification is slow or fails.
Reading settings alone never changes the limit. Legacy draft
approval reads the invoking checkout's settings before proving the draft,
so invalid settings stop publication.

## Install

makina runs on Linux, on Windows through WSL 2, and on macOS. It needs Bun
1.4.5 or later (https://bun.sh), Git 2.39 or later, and Claude Code or
OpenCode. Native Windows is refused, with a message that names WSL 2: install
WSL 2, keep the repository on its Linux file system, and run makina there.

makina is distributed as GitHub releases, not through a package registry. One
command installs it, and the same command later updates it:

```sh
curl -fsSL https://github.com/koraytaylan/makina/releases/latest/download/install.sh | sh
```

Only pre-releases exist so far, and `latest` never names a pre-release, so it
has nothing to download until the first stable release: use
`MAKINA_VERSION=develop` (below), or install from a checkout (also below).

The first time, it asks which host to install for: `claude`, `opencode` or
`all`. Run again, it updates the hosts makina is already installed for without
asking. A session already running keeps the makina it started with.

The script runs any makina command you give it after `sh -s --`:

```sh
url=https://github.com/koraytaylan/makina/releases/latest/download/install.sh
curl -fsSL $url | sh -s -- install claude     # Claude Code only
curl -fsSL $url | sh -s -- install opencode   # OpenCode only; Claude Code need not be installed
curl -fsSL $url | sh -s -- install all        # both
curl -fsSL $url | sh -s -- uninstall          # asks which; or name claude, opencode or all
curl -fsSL $url | sh -s -- doctor
```

The installer links `~/.local/bin/makina` to the copy of `install.sh` in the
installed release snapshot. Add `export PATH="$HOME/.local/bin:$PATH"` to
your shell profile if needed. If another command owns that path, installation
leaves it alone and prints a warning. You can still use the script above.
Rerun it to restore a missing launcher, CLI entry or CLI manifest, or to
restore execute permission on the launcher.

With Bun installed, these commands work offline from the local snapshot.

```sh
makina version             # CLI version and each host's snapshot
makina --version           # just the CLI version
makina doctor              # check the installation and current repository
makina uninstall opencode  # or claude, or all
```

Removing one host keeps the command available for the other. If only a
developer snapshot remains, cleanup retains the last release CLI. Removing
the last host removes the managed link.

Use `makina update` online to fetch the newest release on the installed
channel. If the hosts use different channels, update them separately with
`makina update claude` or `makina update opencode`. Set `MAKINA_VERSION`
to select a specific release or switch channels. For a fork or mirror,
set `MAKINA_REPOSITORY` again when updating.

The download script needs Bun, `curl` and `tar`.
It downloads the release's tarball into a temporary folder, refuses one that does
not match the release's SHA-256 (which catches a damaged download, not a
tampered release), installs the command line's dependencies in that folder from
the lockfile the release ships (`bun install --frozen-lockfile --production
--ignore-scripts`), runs the command line from it and removes the folder. Bun
fetches makina's dependencies from the npm registry.
A direct install allows 60 seconds to look up the newest `develop` tag and
ten minutes to install dependencies. The installed `makina update` command
has a single 30-minute deadline for the entire update.

`MAKINA_VERSION` chooses the release: `latest` (the default), a version such as
`0.1.0`, or `develop`, the newest pre-release of the `develop` branch, which
also needs Git:

```sh
curl -fsSL https://raw.githubusercontent.com/koraytaylan/makina/develop/install.sh |
  MAKINA_VERSION=develop sh
```

`MAKINA_REPOSITORY` names another repository that holds the releases, for a fork
or a mirror.

An install copies makina into a snapshot directory
(`~/.local/share/makina/plugin-snapshot/<version>-<digest>`), installs its
dependencies there with `bun install --frozen-lockfile --production
--ignore-scripts --backend copyfile` (or copies the already-verified dependencies that `install.sh`
installed when complete), then
points the hosts you chose at it: Claude Code through
`env.CLAUDE_CODE_PLUGIN_DIRS` in its user settings, OpenCode through the plugin
entries in `~/.config/opencode/plugins/makina`. The other host's settings and
entries are left exactly as they are. An install for Claude Code first checks
with `claude plugin validate` that Claude Code would load the snapshot, and is
refused, changing nothing, when no `claude` program is on `PATH`. A failed
install restores the original entries and settings when it can do so safely.
Makina rereads Claude Code settings after preparing the snapshot and keeps
intervening edits. If it detects another edit just before replacement or
rollback, it leaves the newer settings in place. Retry once edits have stopped.
Snapshot installs, live deploys and uninstalls that share a destination wait
briefly for one another. If it stays busy, retry when the other command
finishes. Rollback also preserves newer edits it detects in OpenCode entries
and the snapshot pointer.

Then start a new Claude Code session
or restart OpenCode, and run `/makina-init` in a repository. With no host named,
`makina install` updates the hosts makina is installed for, and asks only where
it is installed for none; it is refused, changing nothing, when the Claude Code
settings cannot be read to tell. Without a terminal (a script, CI), a first
install and every `makina uninstall` need the host named.

`makina uninstall` removes makina's folders from `CLAUDE_CODE_PLUGIN_DIRS` (and
the list itself when nothing else is in it) and the OpenCode entries; every
other setting and plugin entry stays. A running session keeps the makina it
started with until it ends. Snapshots are not deleted at once: each stays two
weeks after a host last named it, and a later install or uninstall removes it
after that. Cleanup removes only expired snapshot and staging directories
whose Makina marker matches the directory name. Other files and directories
in the snapshot home are left alone. If cleanup fails after an install or
uninstall, the command reports a warning and succeeds. The host changes
stay in effect.

`makina auth login|logout <github|gitlab|azure|jira> [--host <host>]` stores or
removes a service's token in the system keychain (below). Bare `makina`, `makina help`, `makina version`, and `makina doctor` run even on an older Bun (while `install`, `update`, `uninstall`, and `auth` require the minimum Bun version and refuse native Windows, and `install.sh` installs release dependencies only for `install`), checking the platform, Bun, Git (2.39 or later), whether role shells can be sandboxed, which hosts are on `PATH`, and what makina installed for each and from where. Each line is marked `ok`, `note` or `fix`, and a host whose installed OpenCode snapshot (checking all entry modules, `index.ts` and `tui.ts`, and marking partial or mixed entries `fix`), or whose Claude Code plugin folders (including the paired `packages/claude-guard` plugin), no longer exist or are incomplete is marked `fix`, saying to install makina for it again (a live OpenCode entry of the developer deploy that points at a checkout that is gone is not checked, and is marked `ok`); it exits 0 only when no line is marked `fix`. `makina version` and `makina help` print the version and the commands. `MAKINA_SNAPSHOT_HOME`,
`MAKINA_PLUGIN_ENTRY_DIR` and `MAKINA_CLAUDE_SETTINGS` override the three
locations.

In a Git checkout, `makina doctor` also checks the factory settings. It shows
the delivery mode, concurrency, gate slots, role models and configured gate
names and scopes. A model marked `inherit` uses the chat's selection. Invalid
settings produce a `fix` line and a nonzero exit. Doctor leaves the file alone.
When the Claude Code installation is ready, doctor also checks concurrency
against the role limit in the environment where you run doctor. It names
Claude Code and the limit if you need to lower concurrency. An OpenCode-only
installation skips this check. If Claude Code starts with different environment
settings, its own limit still applies at startup.

Before reusing a snapshot, installation checks its marker, both OpenCode
entry modules, the Claude Code and guard manifests, hooks and entry files
(including the engine server and the program that connects the mod to it),
and the core workspace dependency. Doctor checks the files for each
installed host and names a missing file. Reinstalling the same version
rebuilds a damaged snapshot. If the destination holds an unrecognized
directory, move it aside before retrying.

Each host has its own pointer file in the snapshot directory (`current` for
OpenCode, `current-claude` for Claude Code) that names what is installed for it.
A run started in a session that still runs an older makina says so once, naming
the version the session loaded and the one installed now, so you know to
restart the host; a session that runs what either pointer names says nothing.

#### Storing a token in the keychain

A token can live in the system keychain instead of an environment variable:
set `token_source = "keychain"` in the service's table (or pick the keychain in
`/makina-init`) and store the token once in a terminal:

```sh
makina auth login github            # typed without echo; or: pbpaste | makina auth login github
makina auth login gitlab --host gitlab.example.com
makina auth login jira --host example.atlassian.net
makina auth logout github
```

In `/makina-init` you need not run this yourself: choosing the keychain makes the
setup ask for the token in a secure prompt of your system (a macOS dialog with a
hidden answer, or `zenity` or `kdialog` on a Linux desktop with a display), never
in the chat or a host dialog, which would show what you type. Run the command
for a script, a remote shell, or to change a token later.

The token is stored under the service and the host its address is on, for
GitHub the host its API address serves (`github.com` for `https://api.github.com`,
`<name>.ghe.com` for `https://api.<name>.ghe.com`), so one
login per server: `github.com`, `gitlab.com` and `dev.azure.com` are the hosts
without `--host`, and Jira needs the site's. On macOS makina uses the login
keychain through `/usr/bin/security`; on Linux it uses `secret-tool` (the
`libsecret-tools` package) and a running Secret Service such as GNOME Keyring or
KWallet; other systems refuse and keep to environment variables. The token goes
to the keychain program on its input, never on a command line; a token longer
than 4096 characters, typed or piped, is refused and nothing is stored; it is read back once
to prove it was kept, and is never printed, logged or written to a file of
makina's. A role or gate never sees it: it is read in the host process only when
a service is built. When the keychain holds none for the host a setting names,
the refusal says which `makina auth login` command to run.

### From a checkout

Run `bun install` in the checkout first: it is a Bun workspace whose plugin is
the `packages/opencode` package, and its one `node_modules` sits at the checkout
root. Load the checkout by adding the absolute directory of that package to the
`plugins` array in your global `~/.config/opencode/opencode.json(c)` (preserving
other settings):

```jsonc
{
  "plugins": ["/home/you/Workspace/makina/packages/opencode"]
}
```

Alternatively, add a loader directory under `~/.config/opencode/plugins/`:

```sh
mkdir -p ~/.config/opencode/plugins/makina
cat > ~/.config/opencode/plugins/makina/index.ts <<'EOF'
// Server entry: factory + tools + commands.
export { default } from "file:///home/you/Workspace/makina/packages/opencode/index.ts"
EOF
cat > ~/.config/opencode/plugins/makina/tui.ts <<'EOF'
// TUI entry: /makina-config, the /makina dashboard, /makina-stop, role model pickers and progress footer.
export { default } from "file:///home/you/Workspace/makina/packages/opencode/tui.ts"
EOF
```

That is the entire install: `packages/opencode/index.ts` serves the factory and
commands, `packages/opencode/tui.ts` serves the TUI entry — the `/makina-config`
editor, the `/makina` dashboard, interactive `/makina-stop`, the role model
pickers with `/makina-model-reset`, and the progress footer. (The workspace
keeps its own `node_modules` at the checkout root; the `file://` imports
resolve through the real path.)

OpenCode reloads a plugin whenever a module it loaded changes, and a reload
interrupts every active factory run (which then resumes automatically). Loading
the checkout directly therefore interrupts runs on every saved edit and can load
a half-written or mixed set of modules. While you change this checkout and run
plans at the same time, pin the entries to a commit snapshot instead:

```sh
bun run install                     # snapshot HEAD and point the loader entries at it
bun scripts/plugin-snapshot.ts live # point them, and the Claude Code settings, back at the working tree
```

`bun run install` is not `bun install`: the first deploys this checkout to the
hosts, the second only installs its dependencies. Bun runs a package's `install`
script at the end of every dependency install as well, and started that way the
script changes nothing and prints one line saying so.

`bun run install` exports the committed `HEAD` (never uncommitted edits) into its
own directory under `~/.local/share/makina/plugin-snapshot/<commit>/`. A
snapshot holds its own `node_modules` directory: the checkout's dependencies are
linked, never copied, and each workspace package link points at the snapshot's
own `packages/<name>`, so the snapshot's packages import each other and never
the checkout's working tree. A deploy from a checkout whose `node_modules` lacks
those workspace package links is refused, telling you to run `bun install`. The
deploy names the snapshot in `~/.local/share/makina/plugin-snapshot/current`,
and keeps that snapshot, the one that pointer and the Claude Code settings named
before it, and every snapshot deployed or named within the last two weeks, which
a Claude Code session started from it may still run from; older ones are
removed.

The `index.ts` and `tui.ts` loader entries under
`~/.config/opencode/plugins/makina/` read that pointer and load
`<snapshot>/packages/opencode/index.ts` and
`<snapshot>/packages/opencode/tui.ts`, so the entries themselves never change
and the host has nothing to reload: a deployed version is picked up the next
time the host starts, never as a reload of the running one, and an active run is
never interrupted by a deploy. The one exception is the first deploy after this
checkout became a workspace: it rewrites the two entry files, whose content
names the new `packages/opencode` path, so a running OpenCode reloads the plugin
once at that deploy, interrupting its active runs, which then resume
automatically. The same deploy installs the snapshot for Claude Code, as the
next section describes.

`bun scripts/plugin-snapshot.ts live` points the entries back at the working
tree, which restores the reload on every saved edit; it is the deliberate way
back to that behavior.

### Claude Code plugin

`bun run install` installs the plugin for every new Claude Code session: it names
the snapshot directory and its `packages/claude-guard` folder, the companion
`makina-guard` plugin, in `env.CLAUDE_CODE_PLUGIN_DIRS` of
`~/.claude/settings.json` (under `CLAUDE_CONFIG_DIR` when that is set), in place of
any entry naming a snapshot, this checkout or another folder of either plugin
(another clone, for instance), and keeps every other folder and setting. A settings file it cannot read or replace safely (not a JSON object, an
`env` that is not an object, a plugin folder list that is not a string, read-only,
or hard-linked to another name) is refused before anything changes, as is a
snapshot home or checkout whose path holds the list separator, or a checkout `live`
would name whose path begins or ends with whitespace, and a list your environment exports that the written settings now
override is reported. Before the settings name a new snapshot, `claude plugin validate`
must exit successfully for both plugin folders and report no load errors, and each
folder's hooks modules must then load and register their hooks in a runtime without
the `Bun` global, as Claude Code's mod runtime has none; the validator only analyzes
a hooks module and never runs it. A timeout or failed exit refuses the deploy even if the validator wrote a clean report. The
deploy is refused naming the folder and its errors, and the settings, entries and the sessions that start next keep the
snapshot they had.
A session already running keeps the snapshot it started from, so nothing
deployed since is active in it. Each run such a session starts or resumes says
so in the conversation, naming the version it runs and the deployed one, and
asks for a new session; the run still starts.
`bun scripts/plugin-snapshot.ts live` names the checkout's two folders instead. To try
this checkout for one session without deploying, load both folders directly and empty the
list for that session, since a plugin loaded twice starts no engine server (name
any other plugin folders you keep in the list yourself):

```sh
claude --settings '{"env":{"CLAUDE_CODE_PLUGIN_DIRS":""}}' \
  --plugin-dir /home/you/Workspace/makina \
  --plugin-dir /home/you/Workspace/makina/packages/claude-guard
```

The plugin's folder is the checkout root: its `.claude-plugin/plugin.json` names
the plugin and its MCP server, and `hooks/hooks.json` loads the mod
(`packages/claude/src/register.ts`); everything runs with `bun`, so `bun` must
be on `PATH`. The guard plugin in `packages/claude-guard/` holds
the hooks the mod itself cannot run for agents it spawned; it clears the
permission check on the mod's own engine calls, and it passes every other agent
and prompt through untouched.

The engine is a background server of its own, one for each Claude Code process.
The plugin's MCP server command is only a relay
(`packages/claude/src/relay.ts`): it finds the engine server of its Claude Code
process, or starts one detached, and carries Claude Code's MCP traffic to it
over a Unix socket. The mod talks to the same server over that socket. Its
commands and answers are single requests, and what the server has for Claude's
surface (a report, a notice, a planning question, a role to start or stop, a
redraw, which the server also asks for at its own pace) arrives on one stream
the server pushes to, so the mod asks for nothing on a timer. The server keeps its socket and a credential file, both readable by
you alone, in a directory of its own under the state home,
`$XDG_STATE_HOME/makina/engine/` (by default `~/.local/state/makina/engine/`).
A Unix socket's path is bounded, so a server whose socket path would be longer
than 100 bytes does not start, and says to set `XDG_STATE_HOME` to a shorter
directory.

Because the server is a process of its own, a `/reload-plugins`, a reconnect of
the MCP server and a `/clear` interrupt nothing: the relay and the mod find the
same server again, and what runs carries on. The server ends when its Claude
Code process ends, when no relay has been connected for 30 seconds after it
began to listen while that process lives (the plugin was disabled or removed), or on SIGINT, SIGTERM or
SIGHUP. Its end is the unload: it aborts active runs, saves their checkpoints
and leaves a resume marker, so the next session adopts and resumes them, and it
removes its directory. A server that cannot start says why through the relay,
whose failure Claude Code reports for the plugin's MCP server, and in
`diagnostics.log` under the state home.

Each factory role runs as a background subagent
of this session, in its own checkout, on the model and effort its role is pinned
to; it shows in Claude Code's own tasks list under its title. Roles are confined
as [Role confinement](#role-confinement) describes, by a hook carried on each
role's agent type, which holds with no plugin loaded. Claude Code roles also
need the role sandbox, below (bubblewrap on Linux, Seatbelt on macOS): a role
does not start without it. A role receives your
user-level `CLAUDE.md` in its system prompt and never a project's, so a checkout
a role can write cannot steer a reviewer.

Roles run under Claude Code's concurrent subagent limit
(`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, 20 by default), which `concurrency` may not
exceed and which your main model's own agents share. A role that finds no free
slot waits its turn for up to 30 minutes, then its turn fails naming the limit.

Pressing a task's card or row in the dashboard pane's `Now` tab opens
its detail tab beside the `Now` tab: the task's header, its full log, oldest first, read
from its task log (up to the newest 1000 lines) a page at a time, and an `agent` button when the task has a role. That
button puts the task's latest role in the main view, live; Escape goes back. The press
needs a keyboard focus on the pane
or, in fullscreen, a click. Typing there reaches the role, as it is your authority
to do: a line typed while the role is running becomes part of its turn, with no
trace Makina can see, and a line typed at a role that finished resumes it only
while its type is offered, which is a turn nothing admitted, kept on record in the
plugin's diagnostics; its reply is never taken as a report. Gates and independent
review judge the work either way.

If the log reaches its 1,000-line limit between pages, the pane retries
once and keeps the last complete log if the pages still disagree.

Returning to an open plan tab checks its documents immediately, including
new files in nested folders. If they
haven’t changed, the pane needs only one page request. If the documents
change during a refresh, the pane retries once and keeps the last complete
version if the pages still disagree. The tab shows the first 5,000 lines
across the plan’s documents, including file names, then counts the lines
left out.

A plan row's `start`, `resume` or `stop` button in the dashboard pane's `Plans` tab, and the
same buttons on a card of its `Now` tab, make the pane
a control panel for the checkout's plans. A press asks in a dialog first; its confirm
runs `/makina-implement <plan>` or `/makina-stop-plan <plan>` exactly as typed, so it
starts, resumes or stops that plan with the same refusals, and the result shows as a
toast and on the transcript, since a press has no command output row. A plan whose
dependencies are not yet complete shows a `blocked` button instead, whose press runs
nothing and shows which dependencies block it the same way.

An engine server that ends while roles run, because it was stopped or its Claude
Code process ended, cannot reach a running role in time. Its unload writes each
role's stop marker, which refuses all its tools at once, and the next server stops
every leftover agent and confirms it before it adopts any run; it keeps every resume
marker when one cannot be confirmed. A command a role already had running ends at
that stop or at its 10-minute bound, inside its sandbox. A `/clear` or a
`/reload-plugins` ends none of this: the server and its running roles carry on.

A role's Bash call that outlives Claude Code's 10-minute wait keeps running in the
background. On Linux each call runs in its own process namespace with a private `/tmp` and
`$TMPDIR`; on macOS the Seatbelt sandbox shows no process outside it (see [On macOS: Seatbelt](#on-macos-seatbelt)).
A role has no TaskStop, so the role cannot reach that command through
`ps`, `pkill` or the output file Claude Code names. Instead every command a role runs
is recorded in `shell-jobs` beside its `TMPDIR` in its build directory, which `$MAKINA_SHELL_JOBS`
names: the command, its start time and its state (`running`, `exit <status>`,
`stopped` or `killed`). `$MAKINA_SHELL_JOB` names the running command's own record,
where it can keep output for later calls to read. A later call stops a job by
creating its `stop` file, which ends every process of that call within seconds. The
newest 32 jobs are kept, and each role is told all this in its system prompt.

On a Claude Code build Makina has not been proven on, a notice says so once and the
first role waits while one small agent is started, refused by its hook and stopped,
which spends one short turn on that role's model. A build that fails this probe
refuses roles, naming the build and what failed; the next role tries again.

Until the role process layer is removed, one setting puts roles back on one
headless `claude -p` process each: `MAKINA_ROLE_RUNTIME=process` in `env` of
`~/.claude/settings.json`, read when the engine server starts, with `claude` on
`PATH`. Any other value refuses the server's start. Role processes never load the
plugin folders the settings list, makina's own included, and with them the pane's
cards do not open an agent.

The commands and their Claude Code behaviour are in the [Commands](#commands)
table and the paragraphs after it. `/makina-init` sets up the folder, then asks
you to restart Claude Code in the new folder, because a session cannot move
itself.

`/makina-plan`, `/makina-implement` and `/makina-repair` start their work
directly in this session, without a model turn:

- In an interactive session the dashboard pane opens and shows the work live:
  what is under way: its blocks, cards and the agents at work in them.
- The transcript gets one start line when the work starts and one final summary
  when it ends. Notices along the way are toasts.
- Planning decisions arrive as dialogs, one question at a time.
- A bare `/makina-config` or `/makina-model` opens the `Makina settings` panel.

The main model can still start the same work through the `plan`, `implement`,
`repair` and `watch` tools, and it also has the `verify`, `validate_plan` and
`config` tools; it calls each as `mcp__plugin_makina_makina__<name>`. The dashboard pane, progress band, settings
panel and dialogs draw only in an interactive session: `claude -p` shows text
only, and `/makina` then prints its text summary. The summary reads plan scope
and status. It skips nested documents and idle task packets, and reads direct
task packets for proposals and runs, including landed runs, to show progress.

### Recommended: bubblewrap

On Linux, install [bubblewrap](https://github.com/containers/bubblewrap)
(`bwrap`) so factory roles' shell commands are sandboxed to their own checkout
(see [Role confinement](#role-confinement)). Claude Code factory roles require it:
a role probes bubblewrap at every start, and a role that cannot create its sandbox
does not start, with the refusal `bubblewrap cannot create the sandbox a factory
role runs its shell in, so the role does not start; ...`, so no Bash command of a
role runs without it. Version 0.5 or later is required, since an older bubblewrap
cannot clear a shell's environment and is refused the same way:

```sh
sudo apt install bubblewrap   # Debian, Ubuntu
sudo dnf install bubblewrap   # Fedora, RHEL
sudo pacman -S bubblewrap     # Arch
```

Check that it can create its sandbox for your user with the probe Makina
runs:

```sh
bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- /bin/true && echo sandbox available
```

On Claude Code the start probe also passes `--clearenv`, which bubblewrap older than 0.5
refuses, so an older version is refused there as well.

If the probe fails although `bwrap` is installed, the host forbids the
unprivileged user namespaces bubblewrap needs: on Ubuntu 24.04 and later this is
AppArmor's `kernel.apparmor_restrict_unprivileged_userns = 1`, from which the
distribution exempts its own `/usr/bin/bwrap` through the
`/etc/apparmor.d/bwrap-userns-restrict` profile (a `bwrap` built or installed
elsewhere is not exempt, and the probe fails for it); on other systems check
`kernel.unprivileged_userns_clone` or `user.max_user_namespaces`. Makina probes
once per OpenCode process and remembers the answer across plugin reloads, so
restart OpenCode after installing or enabling bubblewrap. A probe the host ends
early (its 10-second bound, or a spawn failure) is not remembered: the role shell
that needed it fails with that error, and the next one probes again. Without it
on OpenCode Makina still works, with the weaker fallback that [Role
confinement](#role-confinement) describes. A Claude Code role has no fallback:
it does not start. On macOS the sandbox is Seatbelt, [below](#on-macos-seatbelt).

On Claude Code, a role's Bash command is also screened before it runs. A command
that names role state (other roles' bridge tokens and rules files, the engine
server's socket and credential, Makina's state home or the plugin's own code), directly or
through quotes, variables, `cd`, globs or symbolic links, is refused early with
`refused: Bash names <path>, which holds role state ...` and runs nothing. The
screen is an early refusal, not a boundary: bubblewrap masks the same paths for
every command that passes it, and a path computed at run time, or one a script the
command runs names, is stopped only by that mask.

A Claude Code role's checkout must be installed with `bun install --backend copyfile`.
Bun's default `hardlink` backend links dependency files to its cache, and when one of
them shares an inode with the plugin's own code (the plugin was installed with that
backend too), the role does not start. The refusal reads `install the checkout's
dependencies with bun install --backend copyfile, then start the role again`. This
repository's own `node_modules` is copyfile-installed and starts. A planning
checkout Makina keeps under its state home may be installed either way: its files
stay hidden from every role, and only a name for one of them inside a tree the role
can write refuses the start.

A role shell cannot start a nested bubblewrap: inside the role's sandbox, `bwrap`
refuses with `No permissions to create a new namespace`. Repository tests therefore
run host-side through `makina_verify`, never inside a role shell.

### On macOS: Seatbelt

On macOS nothing needs installing. Each role shell command runs under Seatbelt,
the system's own sandbox, as `/usr/bin/sandbox-exec -p <profile> … <shell> -c
<command>; exit $?`, and on Claude Code through the environment loader described below, the same sandbox either way. The profile gives the
view bubblewrap builds on Linux: everything read-only but the role's checkout,
its Git directory, its build directory, the writable trees of the plan's
declared toolchains and its `TMPDIR`; the protected state unreadable wherever it
lies; and, for a checkout-only role, `/Users`, `/Volumes`, `/private/tmp`,
`/private/var/tmp` and `/private/var/folders` hidden, except the role's own
trees and what its scope lets it read (its Git configuration and the declared
toolchains). Check that Seatbelt can be applied where you start the host:

```sh
/usr/bin/sandbox-exec -p '(version 1) (allow default)' /usr/bin/true && echo sandbox available
```

Seatbelt works by refusing, not by showing another file system, so some things
differ from Linux:

- A path outside the view is refused with `Operation not permitted`. It is never
  shown as an empty directory, and a write outside the role's trees fails with
  the same words, not `Read-only file system`.
- There is no process namespace. The shell can neither list, inspect nor signal a
  process outside its own sandbox (`ps`, `pgrep` and `pkill` show nothing). A
  Claude Code role stops a command an earlier call started through that
  command's stop file, as on Linux.
- `TMPDIR` is the role's own scratch directory and is kept between calls; it is
  not an empty file system made for each call. `/tmp` is not writable.
- The login keychain, smart card tokens, the pasteboard, opening a file or an
  application (`open`) and Apple events are refused on every view, and no
  terminal device can be opened. Certificate checks still work, so TLS does.
- The preferences daemon reads or writes a preference domain for a shell only
  where the view itself reads or writes the domain's file. A checkout-only shell
  reads none of your preferences by name (`defaults read`), and on every view a
  `defaults write` of a named domain is refused (`Could not write domain`). A
  property list inside the role's own trees is still read and written by path.
- On Claude Code a loader shell inside the sandbox reads the role's recorded
  environment from a private file, so no value appears on a command line. A name
  that shell cannot export (one that is not an identifier, or a read-only shell
  variable such as `UID`) is left out.
- The sandbox does not die with the shell that started it. A command that
  outlives its call keeps running until it ends or, on Claude Code, its stop
  file is created; a process that left its call's process group is ended only
  by the run's sweep of leftover processes, which finds it by its working
  directory.
- A refused path answers `Operation not permitted` where a missing one answers
  `No such file or directory`, so a shell can learn that a hidden name exists,
  though nothing of what it holds.
- A rule names a path, not a file. So that nothing protected is carried out from
  under its rule, the directory of each writable tree, and every directory
  inside one that lies above a protected or read-only path, can be neither
  renamed nor removed, as on Linux, where each is a mount point. Everything else
  inside a writable tree is created, renamed and removed as usual.
- A path that holds a control character (a newline) cannot be named in a
  profile: the command is then not built and does not run.
- Seatbelt cannot be applied inside another Seatbelt sandbox. A host started
  inside one fails the probe, which runs at every Claude Code role start: the
  role does not start, with the refusal `Seatbelt cannot create the sandbox a
  factory role runs its shell in, so the role does not start; ...`. On OpenCode
  the fallback of [Role confinement](#role-confinement) then applies. For the
  same reason a program that applies a sandbox of its own, as `swift build` and
  Chromium browsers do, fails in a role shell, and so does one that needs more
  rights than its caller (`sudo`, `ps`). Git's keychain credential helper and
  `codesign` with a keychain identity fail because the keychain is refused.
- The profile is an argument of `sandbox-exec`, so the paths of a role's trees
  and of the protected state show in the process list. No environment value
  does.
- Apple marks `sandbox-exec` as deprecated, and it still applies profiles. If a
  later macOS removes it, the probe fails: Claude Code roles then do not start,
  and OpenCode falls back as above.

The network is not isolated, as on Linux.

Two more things differ on macOS, outside the sandbox. macOS shows no process's
environment, so the sweep that ends a finished role's leftover processes by its
private `TMPDIR` cannot run there: it is reported as not done in the diagnostics
log, and a background process a role detached keeps running until it ends or the
run's own sweep, by working directory, finds it. And the watch for a deadlocked
role command reads Linux's `/proc`, so it does nothing on macOS.

On Linux a sweep that cannot read a process of your own user (one that cannot
be dumped, such as `ssh-agent`) is reported as not done in the diagnostics log,
and that process is left running.

## Factory config

`.makina/factory.toml` (absent → defaults) is local repository configuration and
is ignored by Git by default; a fresh run adds the ignore rules and untracks a
previously committed copy without changing its working content, while a resume
skips that migration so it never moves the saved base (landing performs it
afterward). While your checkout holds uncommitted changes the migration waits,
so nothing of yours is swept into its commit; until it has run, `.makina/` can
show as untracked in your `git status`. The file may be a symbolic link, which is read and written where it
leads; what it leads to must be a regular file of at most 1 MiB, else the
settings are refused as unreadable. Unknown settings at the top level, in
tables and within each gate are refused. The error names the key, lists the
allowed settings and suggests a correction when there is a single likely
match. Remove obsolete keys that are no longer listed below. Empty gate
arrays, blank gate names or commands and zero caps are refused except that
`caps.plan_gate_seconds` accepts zero.

Use `/makina-architect-model`, `/makina-developer-model`, or `/makina-reviewer-model`
in the TUI to set that role's override interactively;
each picker edits only its key in a conventional `[models]` table and preserves other settings,
while inline/dotted table representations are refused rather than rewritten.
`/makina-model-reset` removes every role override at once so all roles inherit
the main chat's selected model.
The existing `/makina-config` editor and headless `makina_config` tool still edit
only base branch, land strategy, and concurrency.
The selector uses the documented [dialogs](https://opencode.ai/v2/docs/build/plugins/cli#dialogs-and-toasts)
and [location model catalog](https://opencode.ai/v2/docs/build/plugins/cli#location-data)
APIs; no private picker imports, patched SDK, or OpenCode source changes are needed.

| key | default | notes |
| --- | --- | --- |
| `base_branch` | `"develop"` | fork source and land target; `/makina-init` saves the branch it ran on here when that is not `develop` |
| `land_strategy` | `"squash"` | `squash` or `merge` onto the base branch |
| `concurrency` | `1` | parallel dependency-ready tasks; on Claude Code it may not exceed the host's concurrent subagent ceiling (20 by default, set by `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` in subagent mode), and a larger value is refused with the ceiling named; the tasks that run at once follow the machine's load (see "Load and gate slots" above) |
| `require_unattended_integration_gate` | `false` | require a combined-tree check for auto, watch and automatic resume after reload |
| `gate_slots` | `2` | maximum simultaneous gate commands in this process while the run or proof is active. The smallest active limit wins |
| `journal.max_megabytes` | `2048` | megabytes the repository's [journals](#the-journal) may take together before the longest untouched are removed |
| `task_grain` | — | legacy key validated for compatibility but has no effect; must be `intern`, `standard`, or `coarse` |
| `caps.gate_iterations` | — | legacy key validated for compatibility but has no effect; must be a positive integer, and task retries share `developer_retries` |
| `caps.reviewer_iterations` | — | legacy key validated for compatibility but has no effect; must be a positive integer, and task retries share `developer_retries` |
| `caps.developer_retries` | `3` | fresh retries after the initial failed implementation, then direct architect takeover |
| `caps.developer_steps` | `100` | model steps one developer turn may spend on OpenCode before it is stopped and the task goes to its architect, edits kept; Claude Code does not read it |
| `caps.gate_corrections` | `3` | task gate failures returned to the live implementation session, which keeps its context, for an in-place correction before a failure spends a fresh retry; also the corrections of failing final plan gates one run may spend, one given back each time the plan tier then passes on the corrected tree |
| `caps.task_amendments` | `3` | plan-amendment escalations one task may spend on architect-owned plan blockers, and on an architect standing by work the review rejected, before another fails it; an amendment that only adds toolchains is refunded |
| `caps.plan_gate_seconds` | `120` | the longest one whole sweep of opted-in gates may take and still run after landings during a run, so a landing that breaks the combined tree is corrected when it lands; once a sweep exceeds this duration, the next sweep is the mandatory final one; `0` never sweeps a landing |
| `caps.gate_confirm_seconds` | `60` | the longest a failed final plan gate may have run and still be run a second time to confirm the failure; a longer gate's first failure stands |
| `caps.agent_retries` | `3` | transient model/network retries, backoff doubling up to 30 s per retry |
| `caps.agent_retry_backoff_ms` | `500` | backoff before the first retry |
| `caps.plan_critic_iterations` | `3` | bounded author/independent-review passes per plan |
| `caps.integration_review_iterations` | `3` | the passes a repair may spend: its architect passes and its independent review passes are each capped at this many; main-chat planning's high-level integration review treats it as a hard total of review rounds, with no convergence extension and no four-times ceiling |
| `caps.review_rounds` | `5` | feedback rounds one delivered request may spend, answering what its reviewers asked for, before the run stops and waits for a person; at least `1` |
| `[[gates]]` | none | a `scope = "task"` gate judges every task in its own worktree (a shared one that also fails on the task's base is reported but not charged); every other gate judges the completed plan checkout, before landing |
| `gates.scope` | `"integration"` | explicit `"task"` gates run first and also serve fresh-checkout task witnesses; prefer them for fast, focused proofs |
| `gates.after_landing` | `false` | additionally run this repository gate on the incomplete tree after task landings, subject to `caps.plan_gate_seconds`. Only valid for integration gates in factory.toml. |
| `gates.inputs` | absent | optional complete repo-relative input globs for content-addressed reuse of successful proofs; omitted means the checkout's complete content is the input |
| `gates.timeout_ms` | `3600000` | positive execution deadline in milliseconds per gate; increase explicitly for longer required proofs |
| `gates.fix` | absent | optional command that corrects what the gate checks, such as the formatter behind a formatter check; the host runs it itself when the gate fails (see [Gate fixes](#gate-fixes)) |
| `models.spawn` | — | legacy compatibility key; implementation roles always delegate |
| `models.orchestrator` | — | retired: the model of the coordinator that once drove each task. The host drives every stage itself now, so the key still loads from an existing settings file, is checked for shape, and is otherwise ignored: never looked up, never offered by a picker, and a reset of every role model (`/makina-model-reset`, or the picker's reset) removes it with the role overrides |
| `models.developer` | main chat's model | subagent model for develop, gate feedback, and conflict resolution |
| `models.reviewer` | main chat's model | subagent model for independent task review rounds and planning reviews |
| `models.architect` | main chat's model | subagent model for task consultations, takeover and repair architects |
| `[github]` | absent | how makina reaches GitHub; needed by a GitHub source or GitHub delivery |
| `github.token_env` | required unless `github.token_source` is set | the upper-case name of the environment variable that holds the token (never the token itself) |
| `github.token_source` | absent | `gh` or `keychain`, instead of a variable. `gh` takes the token from the login of the GitHub command line (`gh auth login`); makina runs `gh auth token --hostname <host>` for the GitHub host `github.api_url` serves (`github.com` for the default, `<name>.ghe.com` for `https://api.<name>.ghe.com`) each time it builds the service, keeps the answer in memory only and never writes or logs it. Set it or `github.token_env`, never both. A missing `gh`, a login for another host or an answer that is not a token is a refusal that names the setting and quotes nothing. `keychain` reads the token `makina auth login github` stored in the system keychain (see [Storing a token in the keychain](#storing-a-token-in-the-keychain)) |
| `github.api_url` | `"https://api.github.com"` | the API's address; for a GitHub Enterprise Server, `https://host/api/v3`; stored without a trailing slash |
| `github.api_version` | `"2026-03-10"` for `https://api.github.com`, `"2022-11-28"` for any other address | the REST API version every request asks for: `2022-11-28` or `2026-03-10`. A GitHub Enterprise Server serves `2022-11-28`; set this only when yours serves the newer one too (see [Services you host yourself](#services-you-host-yourself)) |
| `github.repository` | read from the remote | `owner/name` |
| `[gitlab]` | absent | how makina reaches GitLab; needed by GitLab delivery |
| `gitlab.token_env` | required unless `gitlab.token_source` is set | the upper-case name of the environment variable that holds the token (never the token itself) |
| `gitlab.token_source` | absent | `keychain`: read the token that `makina auth login gitlab` stored in the system keychain instead of a variable (see [Storing a token in the keychain](#storing-a-token-in-the-keychain)). Set it or `gitlab.token_env`, never both |
| `gitlab.api_url` | `"https://gitlab.com/api/v4"` | the API's address; for a GitLab you host, `https://host/api/v4`; stored without a trailing slash |
| `gitlab.project` | read from the remote | the project's path, two or more names such as `group/subgroup/name` |
| `[azure]` | absent | how makina reaches Azure DevOps with a personal access token; needed by Azure Repos delivery or an Azure Boards source |
| `azure.token_env` | required unless `azure.token_source` is set | the upper-case name of the environment variable that holds the personal access token (never the token itself) |
| `azure.token_source` | absent | `keychain`: read the personal access token that `makina auth login azure` stored in the system keychain instead of a variable (see [Storing a token in the keychain](#storing-a-token-in-the-keychain)). Set it or `azure.token_env`, never both |
| `azure.api_url` | read from a remote on dev.azure.com or `<organization>.visualstudio.com` | the collection's address: `https://dev.azure.com/<organization>`, or for an Azure DevOps Server you host `https://host/tfs/<collection>`, which must be set; stored without a trailing slash |
| `azure.project` | read from the remote | the project's name, one name without a slash |
| `azure.repository` | read from the remote | the Git repository's name in the project, one name without a slash; delivery only |
| `azure.reviewers` | `[]` | the sign-in names (`ada@example.com`) of the people whose pull request comments are read as review feedback; at most 50. Azure DevOps cannot say who may write to a repository, so with none named no comment is feedback and a delivered request only waits for its merge |
| `[jira]` | absent | how makina reaches Jira; needed by a Jira source |
| `jira.site` | required | the site's address, such as `https://example.atlassian.net`, or a Jira Data Center's with its context path if it has one, such as `https://host/jira`; stored without a trailing slash |
| `jira.deployment` | `"cloud"` | `cloud`, or `datacenter` for a Jira Data Center, which you host yourself and which signs in with a personal access token alone |
| `jira.email_env` | required on `cloud`, refused on `datacenter` | the upper-case name of the environment variable that holds the account's email address |
| `jira.token_env` | required unless `jira.token_source` is set | the upper-case name of the environment variable that holds the API token (never the token itself) |
| `jira.token_source` | absent | `keychain`: read the API token that `makina auth login jira` stored in the system keychain instead of a variable (see [Storing a token in the keychain](#storing-a-token-in-the-keychain)). Set it or `jira.token_env`, never both |
| `[source]` | absent (the plan records themselves) | where objectives come from when not from the chat |
| `source.kind` | required in the table | `plans` (the default, spelt out), `github`, `gitlab`, `azure` or `jira`; `github`, `gitlab`, `azure` and `jira` need their service table |
| `source.approve` | required for `github`, `gitlab`, `azure` and `jira`, no default | `manual`: each item, once read, waits until a person runs `/makina-approve plans/item-<key>` (see [How a tracker item is read](#how-a-tracker-item-is-read)); `automatic`: the item's branch is approved in code and work on it starts with no approval |
| `source.labels` | `["makina"]` | `github` and `gitlab`: open issues that carry every label listed are taken; `azure`: open work items that carry every tag listed (a tag holds no `;`); 0 to 10 labels, each non-empty, without a comma, no label twice; empty only beside `source.assignee` or `source.milestone`. The former `source.label` is refused with a message that names `labels` |
| `source.assignee` | absent | `github` and `gitlab`: only issues assigned to this account are taken; one account name, with or without a leading `@`, not `none` or `*`. `azure`: the account's sign-in name, such as `ada@example.com`, kept whole, without spaces, quotes or commas |
| `source.milestone` | absent | `github` and `gitlab`: only issues whose milestone has exactly this title are taken; `azure`: only work items whose iteration path is exactly this, such as `Web\Sprint 1`, which TOML takes as `'Web\Sprint 1'` (a literal string) or with the backslash doubled |
| `source.title` | absent | `github`, `gitlab` and `azure`: only items whose title contains this text, case ignored; it only narrows. `plans`: auto mode and `/makina-watch` start or resume only the plans whose title or slug contains this text, case ignored; `/makina-implement <plan>`, a plugin load's resume and a run already under way are not filtered |
| `source.jql` | required for `jira` | `jira` only: the filter that admits an item; not empty. On Jira Cloud the query is checked by Jira itself before it is searched, so a misspelt field or a project the account cannot see is a refusal that quotes Jira's message, never an empty list (Data Center refuses such a search itself) |
| `source.started`, `source.done` | absent | For `jira`, name the transitions for a plan ready for approval and for completed work. For `azure`, name the Boards states to use on intake and on landing, such as `Active` and `Closed`. Omit either setting to skip that change. Names must be nonempty. |
| `[delivery]` | absent (a local landing) | how a finished plan is delivered |
| `delivery.kind` | required in the table | `local` (the default, spelt out) or `pull_request` |
| `delivery.forge` | read from the remote's host, for github.com, gitlab.com, dev.azure.com and `<organization>.visualstudio.com` | `pull_request` only: `github`, `gitlab` or `azure`, required when the remote is on a server you host; the matching service table must exist, and when no forge is named at least one of `[github]`, `[gitlab]` and `[azure]` must |
| `delivery.remote` | `"origin"` | `pull_request` only: the Git remote the request's branch goes to; not empty, no whitespace, not starting with `-` |
| `delivery.draft` | `false` | `pull_request` only: open the request as a draft |
| `watch.poll_seconds` | `60` | seconds continuous mode waits between looks when it has nothing to do; `15` to `3600` |

The tables of services, sources, delivery and watching are file-only, like
`[caps]`: `/makina-config` and the `makina_config` tool do not edit them, and
editing the three keys they own leaves these tables byte for byte as written.
The one exception is `[source]`, which the `watch` tool replaces whole when you
tell the main chat which work to watch (see
[Starting the watch by talking](#starting-the-watch-by-talking)); it writes no
other table.
A token is never written in the file: the settings name the environment
variable that holds it (`token_source = "keychain"` names the system keychain instead, and for GitHub `token_source = "gh"` the login of the `gh` command line), a value that is not a variable name is refused (the
refusal does not repeat it), and a token is read from the environment (or from `gh`, or the keychain) when the service is built for a delivery step or a source read. Every variable named in `token_env` or `email_env` is removed
from the environment of every role (its process and its shell) and of every
gate, fix, witness and setup command, so a gate that needs a token of its own
must read it from a variable these settings do not name. An address (`api_url`,
`site`) must be `https`, except for a loopback host, so a token never crosses a
network in clear text. `source.kind =
"plans"` and `delivery.kind = "local"` are the defaults spelt out and change
nothing.

Every condition of a GitHub, GitLab or Azure Boards source must hold, and makina checks each
again on every issue the service returns. A label, an assignee and a milestone
can be set only by people the repository trusts with that, while anyone who may
open an issue chooses its title. So `source.labels = []` is accepted only
beside `source.assignee` or `source.milestone`: a title alone, or no condition
at all, would let strangers hand makina work. The `/makina-watch` start line,
`/makina-watch status` (its `Work:` line) and the intake notices name the
selection in force, for example `GitHub issues of owner/name labelled "makina"
and assigned to octocat`. When a plan filter leaves unfinished plans out, a
bare `/makina-implement` that starts nothing, the watch's wait and
`/makina-watch status` say so, with the filter text and how many plans it
leaves out. A bare `/makina-implement` whose settings cannot be read is
refused, since its plan filter cannot be read.

The dashboards check the first 10 pages of GitHub, GitLab and Jira
independently of the watch. If more pages remain, they name the first
unchecked page. Counts then cover only listed items and saved records.
Claude Code marks that queue with a `+`. The watch can find additional
work beyond those pages. Opening the dashboard never moves the watch's
position.

The watch reads up to 10 pages per look on GitHub, GitLab and Jira.
If those pages contain nothing it can take and more remain, the Now view
and `/makina-watch status` show the next page. The watch continues there
on the next poll, even after a restart. Page changes stay out of the
conversation so repeated scans of an unchanged queue report idle once.
It starts over after checking the last page or when you change the filter
or JQL query. Naming an item directly leaves the watch’s place unchanged.
Jira uses the query’s ordering or defaults to oldest first. GitLab lists
open issues oldest first. A GitLab title filter needs the entire listing
within 10 pages. Narrow a larger listing by label or assignee.

GitHub is asked for the labels, assignee and milestone number when makina
can resolve it. Makina reuses a milestone number for up to one minute.
Then it checks the title again and drops the old number if the listing
no longer includes it. The 10 issue pages include matching open issues and pull
requests (at most 1,000 entries), oldest first.

When the listing exceeds 10 pages and makina must match a title or could
not resolve the milestone within GitHub's first 10 pages of milestones,
the look fails with `GitHub listed more than 10 pages of the open issues the
source's filter selects, so they cannot all be read`. Narrow the source with
a label or an assignee. For example, to take only the issues labelled
`makina` that are assigned to you:

```toml
[source]
kind = "github"
approve = "manual"
labels = ["makina"]
assignee = "your-account"
```

A GitHub issue's sub-issues are part of its item. makina reads them with the
issue: the issue is one plan and each open sub-issue is one task of it, as
written, and an issue without open sub-issues is one plan with one task.
makina closes the open sub-issues with the issue once the item's plan is
complete. A closed sub-issue is done and is no task: its readers are told its
number and title, nothing more. Nothing is planned or cut up; see
[How a tracker item is read](#how-a-tracker-item-is-read).

- A sub-issue needs no label of its own. `source.labels`, `source.assignee`,
  `source.milestone` and `source.title` select the issue; its open sub-issues
  are part of it whatever they carry, since on GitHub only a person who may
  triage the repository can attach a sub-issue, as only such a person can set
  a label. Its text is worked from as the issue's is, so attach to a selected
  issue only what you would label yourself. To take one parent issue whose
  sub-issues share its label, name the label and a text only the parent's title
  holds:

  ```toml
  [source]
  kind = "github"
  approve = "manual"
  labels = ["spec:specified"]
  title = "[PDX]"
  ```

- A sub-issue that the filter also selects is never taken as an item of its own
  while its parent issue is selected. If the listing spans several passes,
  makina checks each missing parent in the same repository once per listing,
  including parents on earlier pages.
  If GitHub cannot identify a required parent, intake waits and reports the
  failure.
- If GitHub's sub-issue count and listing disagree, the listing repeats a
  sub-issue, or an issue names a parent whose count or listing leaves it
  out, makina reads the parent again and checks that it is still open,
  still matches the source and has no selected parent. It skips an issue
  that no longer qualifies. Otherwise it uses the updated issue and fetches
  its sub-issues again. If the problem persists, the watch
  defers that issue and continues looking for independent work. The dashboard
  shows the cause and earliest retry time. The delay starts at one minute,
  doubles up to ten minutes and survives a restart. Check that the configured
  GitHub credential can see every sub-issue. Naming the issue with
  `/makina-implement <item>` retries it immediately. Connection, authentication
  and service failures still pause intake for the whole queue.
- An item is blocked, with the cause posted
  on the issue and nothing read, when an open sub-issue lies in another
  repository or has sub-issues of its own (those
  are not read); when GitHub lists more sub-issues than makina reads; and when
  the issue, its sub-issues and their comments are more than 262,144 bytes of text or more than
  100 sub-issues. A reader is shown 8,000 characters of the issue's own description
  and 20,000 of each sub-issue's, and the newest 30 comments of each issue, each
  cut to 4,000 characters; a longer text is cut in the middle, and the
  text says how much was left out. Edits to omitted description text
  count as changes too. A blocked
  item is read again once its title, its description or one of its sub-issues
  changes, or when you name it with `/makina-implement <item>`; its comments
  are no part of that change.
- makina comments on the issue and, once a sub-issue's reader found something
  to say about it, on that sub-issue (see below). A sub-issue someone adds
  after the item was taken is not part of its plan and is not closed with it.

GitLab, Azure DevOps and Jira items are read without their child items, linked issues or comments: an item of theirs is one plan with one task, read as listed, by its title and description.

### Azure DevOps

Azure DevOps works as a forge (Azure Repos pull requests) and as a source
(Azure Boards work items), signed in with a personal access token. Create one
for the organization, with the scopes **Code: Read & write** for delivery and
**Work Items: Read, write & manage** for a source, and export it in the shell
that starts the host:

```toml
[azure]
token_env = "AZURE_DEVOPS_TOKEN"
reviewers = ["ada@example.com"]       # whose pull request comments are feedback

[delivery]
kind = "pull_request"

[source]
kind = "azure"
approve = "manual"
labels = ["makina"]                   # work item tags
```

- **Where things are.** A remote on `dev.azure.com`
  (`https://dev.azure.com/<organization>/<project>/_git/<repository>` or
  `git@ssh.dev.azure.com:v3/<organization>/<project>/<repository>`) or on
  `<organization>.visualstudio.com` names the collection, the project and the
  repository itself. An Azure DevOps Server you host does not: set
  `azure.api_url` to the collection (`https://host/tfs/<collection>`),
  `azure.project` and `azure.repository`, and name the forge with
  `delivery.forge = "azure"`. A setting always wins over the remote, and the
  remote's collection is used only when `azure.api_url` is that collection or
  absent. Requests ask for REST API version 7.0, which Azure DevOps Services
  and Azure DevOps Server 2022 serve.
- **Delivery.** The branch is pushed with your own Git credentials, as for
  the other forges; the token authorizes API calls only. The request is a pull
  request, opened with its title and description (Azure DevOps keeps at most
  4,000 characters of a description, so a longer one is cut), a draft when
  `delivery.draft` says so, and found again, never opened twice, by its source
  branch. A comment makina posts is a resolved thread, so a branch policy that
  requires comments to be resolved is never blocked by it.
- **Review feedback.** Azure DevOps cannot say who may write to a repository,
  so a comment is feedback only when its author's sign-in name is in
  `azure.reviewers`. Such a comment in a thread that is still active asks for
  changes; a comment in a resolved thread, a system entry, and anyone else's
  comment never do, and an unnamed author's text is never read. With no
  reviewers named, a delivered pull request waits for its merge and no
  feedback round starts.
- **Work items.** A source takes the open work items of the project that
  carry every tag in `source.labels` and meet `source.assignee` and
  `source.milestone` (an iteration path), each checked again on every item the
  service returns, since Azure's tag match is a substring match. Open means
  not in the state `Done`, `Closed`, `Removed` or `Resolved`, nor in
  `source.done`. A work item's description, repro steps and acceptance
  criteria, which are HTML, are read as plain text. makina comments by adding
  to the item's discussion, and moves the item to `source.started` and
  `source.done` when you name them; an item already in that state is left
  alone, and a state Azure refuses is a failure that quotes its message.
  A pull request's description names the item by its id and web address, as
  it does for the other trackers.
- **Limits.** A merged request whose head commit this repository no longer
  holds cannot be fetched back, because Azure DevOps keeps no ref for a pull
  request's head; makina then says so and the plan stays in review.

`source.approve = "automatic"` together with local delivery leaves no human
review before code lands on the base branch: the plan is approved by code, the
run is accepted by its own reviewers, and nothing waits for a person. With
`delivery.kind = "pull_request"` the request itself is still reviewed by a
person before it merges.

Per-role models: `[models]` optionally names a
`provider/model[#variant]` id per role (model IDs may include `/`) —
the host starts each stage's role child on its role's model, while the final plan
gates remain host work.
A role left unset still delegates, explicitly pinned to the main chat's selected
model (including its variant); a missing selection refuses before any work.
Subagents are never spawned model-less.

### Services you host yourself

GitHub, GitLab, Azure DevOps and Jira work the same on a server your company hosts: a GitHub
Enterprise Server, a self-managed GitLab, an Azure DevOps Server and a Jira Data Center. Each table
takes the server's address, and delivery takes the forge's name, because a
remote's host tells the forge only for github.com and gitlab.com:

```toml
[github]
token_env = "GITHUB_TOKEN"
api_url = "https://github.your-company.example/api/v3"

[gitlab]
token_env = "GITLAB_TOKEN"
api_url = "https://gitlab.your-company.example/api/v4"

[azure]
token_env = "AZURE_DEVOPS_TOKEN"
api_url = "https://tfs.your-company.example/tfs/DefaultCollection"
project = "Web"
repository = "site"

[jira]
site = "https://jira.your-company.example"
deployment = "datacenter"
token_env = "JIRA_TOKEN"

[delivery]
kind = "pull_request"
forge = "github"
```

- **GitHub Enterprise Server.** `api_url` ends in `/api/v3`. Every request
  names the REST API version it wants, and a server asked for one it does not
  serve refuses the request with `400`. So makina asks `https://api.github.com`
  for `2026-03-10` and every other address for `2022-11-28`, the version every
  Enterprise Server serves. `github.api_version` names the other one when your
  server serves it; the refusal's own message lists the versions it serves.
  Sub-issues are read when the server has them, and so are an issue's dependencies ("blocked by"): a server without that API is read as having none.
- **GitLab.** `api_url` ends in `/api/v4`, after the path GitLab is served
  under when it has one. Name the address GitLab uses for itself (its external
  URL). A listing's next page is followed only at the address its first page
  was asked at, so the token never reaches another host; a refusal for that
  reason names both addresses.
- **Azure DevOps Server.** `api_url` is the collection, with the path the
  server is served under (`/tfs/<collection>`), and `project` and `repository`
  are set, because the remote's address does not tell the collection. It needs
  version 2022 or later, which serves the REST API version 7.0 makina asks for.
- **Jira Data Center.** `deployment = "datacenter"` sends a personal access
  token (Jira 8.14 or later) as a bearer credential, and `email_env` is
  refused. A user name with a password is not supported. `site` keeps a
  context path, and so does every item's link.
- **The repository.** For a source and for delivery, it is read from the remote only when the remote is on the host `api_url`
  serves: for GitLab the host of `api_url`; for GitHub that host too, or, when the API is served at the
  root of an `api.` host (`https://api.github.com`, `https://api.<name>.ghe.com`), that host without its
  leading `api.`. Otherwise set `github.repository` or `gitlab.project`: a remote on another host is
  refused with its host and the address `api_url` names, and that address is asked nothing. Azure DevOps
  is read from the remote only when it is on dev.azure.com or `<organization>.visualstudio.com`;
  otherwise set `azure.api_url`, `azure.project` and, for delivery, `azure.repository`.
- **Certificates.** An address must be `https`. By default the host trusts
  the certificate authorities it ships with and does not read your operating
  system's, so a server with a certificate from your company's own authority
  is refused even when your browser reaches it. It is trusted once
  `NODE_EXTRA_CA_CERTS` names that authority's certificate file (PEM) in the
  shell that starts the host. Without it the request fails at once, is not
  retried, and the failure names the variable. makina has no setting that
  switches certificate checks off.
- **Proxies.** `HTTPS_PROXY` and `NO_PROXY`, set where the host starts, apply
  to these requests.
- **Git.** The push and the fetches of request delivery are Git's own. They
  use the remote's URL with the credentials, the certificate authorities and
  the proxy your Git already has (a credential helper, ssh keys,
  `http.sslCAInfo`). A token in these settings authorizes API calls only.

### Verification ownership

Factory developers and task reviewers cannot execute raw shell commands;
they implement using file tools and request a host-bound check by name through
`makina_verify` (without a name, it lists available checks; `all: true` runs the
whole catalog in order, except checks marked `requestOnly`, which run only by name). A developer's and a reviewer's catalog is every gate its task is
accepted against, its own task checks and the configured task-scoped gates. A request for a gate outside that catalog is
refused with the catalog the role may request, so a role never guesses which
gate to run instead.
Commands, checkout, and deadlines come from the host, not the model; no worker
can run a command outside its catalog, even through composed shell commands or
interpreters.

When a task check repeats another check's command, inputs, setup, fix and
deadline in the same scope, the host runs it once per sweep. Either name
works in `makina_verify` and uses the same proof. With `all: true`, each name
gets a row and `sameAs` points to the first name for shared results. The
review evidence names every check that result covers.

Architects are exempt from this restriction: task consultations, escalated
takeovers may use shell diagnostics and heavy/full
suites when the failure requires them, and `makina_verify` exposes all
configured gates to them. Plan-tier checks that differ only in their deadlines
keep separate names in an architect's catalog.
Architect sessions carry an all-tools allow rule and no Git denial. Implementing architects also deny delegation to a subagent, the host tools that reach past their own session (a session move, a scheduled prompt, a new worktree, a generated image, the terminal UI's terminal tools) and nested lifecycle runs (implement, plan, repair, repair feedback and watch); read-only consultation and repair reviewers deny the same, and edits. Every role
writes only inside its own checkout (see [Role confinement](#role-confinement)).
Role scope, bounded execution, memory checks, and independent host acceptance
remain workflow contracts; tool access never marks work accepted or landed.

Gates without `scope = "task"` judge the combined plan tree after all tasks
land on the plan branch. Configured gates with `after_landing = true` also
check intermediate landings. Task-scoped gates serve
fresh-checkout task witnesses, so keep them focused, and they are the only
gates a task is accepted against. Only a failure the task's base already has is
excused, so planning must keep every task-scoped gate green after its own task
lands; a plan-wide check may need a later task's work, because it is judged on
the finished plan. When an architect already ran a repo-wide gate by name on a
task's checkout and it passed, the task review's host evidence also carries
that recorded pass for the identical content; nothing runs again for it, and a
gate no role proved there stays unreported until the plan tier runs. The review
evidence names the plan's repo-wide gates, and a reviewer is told that a packet
step or Done when that also names one of them is met by the plan-tier run:
that gate having no result for the task is never a task-review finding, so a
plan's own wording cannot fail a task for a gate the host runs at the plan tier.
Task Done whens that require execution must be covered by approved task checks,
otherwise implementation refuses before creating workers or changing the repository.
The host reads each pending task's Done when for commands: a code span of two or
more words that starts with one of the plan's declared `toolchains`. Each must
be run whole by a check the host runs for that task (its own `checks` and
`setup_checks`, the plan's, or a configured gate). The program must run with
the same arguments and options in the same order. Printing a command does
not run it. For example, neither `echo cargo test --workspace` nor
`cargo test --workspace --no-run` proves `cargo test --workspace`.
For `cargo test` and `cargo clippy`, the comparison ignores only `-q`,
`--quiet` and `--message-format=short` before `--`. The validator recognizes
individual steps in a check, including commands in conditions, branches,
loops, groups, common shell wrappers and command substitutions.
It compares the written commands and cannot predict which
conditional branches will run. For a compound command in Done when, use
the whole check verbatim or name the check.
A check that runs the command with a further argument
proves less than the Done when names, so `cargo xtask integration` is not
proved by a check that runs `cargo xtask integration webhook_receiver`. Naming
a check instead of spelling its command always passes. Not judged: a task that
declares no check of its own (configured gates alone prove it), a plan that
declares no toolchains, and a span with a word ending in a colon (quoted
output such as `test result: ok`). A command no approved check runs is reported
by `makina_validate_plan` and by planning, refuses implementation with a refusal
the automatic repair corrects, and makes the host discard a task's plan
amendment that writes one.
Workers finish related edits before checking, and task reviewers consume the actual
host evidence instead of running another copy of a full suite. Review begins
only after the task checks pass.

Without configured gates, the host runs only the approved checks. It no
longer adds a placeholder `true` command or counts it in delivery reports.
Explicitly configured gates keep their names and commands.

New plans carry executable authority with their approval rather than relying on
an unconfigured local gate catalog: each task frontmatter declares nonempty
`checks` for its exact focused Done when, unless a configured task-scoped gate is its only proof; while `PLAN.md` frontmatter declares
nonempty `checks` for required group/full proofs, for example:

```yaml
# Task frontmatter (automatically task-scoped)
checks:
  - name: focused-proof
    command: bun test test/example.test.ts
```

```yaml
# PLAN.md frontmatter (automatically integration-scoped)
toolchains: [bun, bunx, git]
checks:
  - name: lint
    command: bun run check
  - name: suite
    command: bun run test
  - name: types
    command: bunx --no-install tsc --noEmit
```

These immutable approved commands use the same `name`, `command`, `timeout_ms`
and optional complete `inputs` contract as configured gates; conflicting names,
invalid scopes and no-op packet checks fail closed, and worker-supplied command
text never grants authority; task-local names may repeat across packets.
The host supplies their actual checkout-bound output to task review; a packet
proof runs only in its own task's sweep and never again in the final plan gates.

`toolchains` lists every program the plan's checks, setup, witnesses and
architect diagnostics run from a shell. Planning authors discover it from the
repository's build files and checks, and the host checks it during authoring
and approval: each name must resolve on the login `PATH`, and a check whose
program is installed under your home directory but not listed is refused with
the program's name. Roles' sandboxed shells keep only these toolchains (see
[Role confinement](#role-confinement)). A run that finds a program missing
recovers through a plan amendment that adds it, which the host checks the same
way; a task amendment that only adds toolchains does not spend one of the task's
`caps.task_amendments` (up to three such refunds per task). A repair's roles keep
the toolchains its target plans declare. A plan approved before `toolchains`
existed, and a repair of one, keeps every home toolchain. Planning authors cannot read
your local `.makina/factory.toml`, so the plan owner's prompt lists its
configured gates.
Planning authors and reviewers must establish a permitted focused proof route,
expected named tests/output, authorized setup ownership, and feasible architect
takeover without changing approved scope; shell access, dependency installs or
full-suite execution must never be assigned to developers/reviewers.
Existing approved plans can continue using explicitly configured task gates.

```toml
[[gates]]
name = "focused-proof"
scope = "task"
command = "bun test test/gates.test.ts"
inputs = ["src/**", "test/gates.test.ts", "package.json", "bun.lock", "bunfig.toml"]

[[gates]]
name = "full-suite"
scope = "integration"
command = "bun run test"
```

Omit `inputs` to check the whole checkout. A root entry such as `"."` or `"./"`
is refused in both configured gates and plan checks.
Directory inputs include every descendant, so `"src"`, `"src/"` and `"src/."`
cover the same files. Makina resolves standalone `.` segments and repeated
slashes before glob matching. A literal input may be absent, and a glob may
have no matches. Creating a file they cover invalidates the previous pass. Makina
rejects a literal path through a symlink even when its final entry is absent.
Proofs with declared inputs saved before this change run again.
Supply `inputs` for reproducible checks that depend on less than the whole
checkout, listing their **complete** input closure, including test
configuration, scripts, fixtures, manifests, lockfiles, and any ignored
dependencies that affect the result. Each gate also tracks the `inputs`
declared by its `setup_checks`, including ignored files, even when the
gate checks the whole checkout. Changing a setup input invalidates the
saved proof. Preparation must leave its own declared inputs and those of
earlier setup steps unchanged. A gate without `inputs` is keyed on the
checkout's complete content instead: HEAD plus every staged, unstaged and
untracked byte (ignored build output excluded), so it reruns after any change to
the checkout and is reused only for an identical one; a run that changes the
checkout itself is never reused. Makina hashes the working bytes of every
tracked file before line-ending conversion or clean filters, even when Git
reports a clean checkout. Proofs from the previous cache format run again.
An upstream branch moving during a check does not invalidate the checkout.
Changing the checked-out branch or its HEAD still invalidates it.
If Git lists a path that cannot be decoded as UTF-8, Makina cannot verify the
checkout snapshot and refuses a checked gate.
Matching includes hidden and ignored files; additions, deletions, contents,
permissions, command, deadline, host environment, and checkout identity affect reuse, and symlink
inputs are refused because their targets may escape the declared closure.
The environment key includes host session variables visible to the command and
the merged login-shell `PATH`. Makina also checks Bash and programs named in
checks and setup, including quoted names and commands inside shell conditions,
branches, loops and groups. It compares resolved paths, device and inode
numbers, mode, size and modification and change times. It does not read
executable contents for programs found on the search path. For a literal
checkout path such as `./gradlew`, `./scripts/check.sh` or `vendor/bin/phpunit`,
Makina hashes the script (up to 1 MiB) and checks its interpreter, including
a single program named by `#!/usr/bin/env`. This also covers ignored scripts
and gates with other declared inputs. Fresh scratch directories do not affect reuse.

When Makina cannot identify a program, for example when a variable supplies
its name or a command runs through `sh -c`, it skips reuse for that gate and
for readiness proofs that run it. This includes quoted `PATH` assignments,
dynamic variable names in `export` or `unset`, and shell builtins that can
change executable lookup, such as `declare`, `hash` and `printf -v`.
Static exports of unrelated variables can still reuse proofs. Makina runs
setup with uncertain executable lookup separately for each gate.
When `BASH_ENV` names a Bash startup file, gates, setup
commands and readiness proofs run afresh because that file can change
the commands or their environment. A checkout script reached through a symlink, a possible
change of working directory or an unsupported interpreter also requires a
fresh check. When a preflight or witness uses a checkout program, readiness
runs fresh because the working tree cannot identify the script in a
temporary checkout. A wrapper's dependencies, changes to `PATH` inside a script
and edits that preserve all checked metadata can escape
detection. To force fresh gate and readiness proofs after such a change,
start the host with a new value for an inherited variable, for example
`MAKINA_PROOF_EPOCH=2026-12-20-a opencode`. Keep that value for later reuse.
Concurrent checked requests for the same gate and environment in one
checkout share setup and execution when caching is enabled. A waiting
request rechecks its inputs before reusing a passing proof. Cancelling
a waiter leaves the running verification alone. If the owner cancels,
a waiting request can run the check itself. The Now view distinguishes
waiting for another verification from waiting for a free gate slot.
In one host process, checked requests that use setup with caching enabled
take turns in the same checkout, even for different gates. Each keeps the
checkout through the checks that use its setup. Different checkouts can
proceed in parallel.

At admission, makina announces whether verification covers individual tasks
alone or also the combined tree. When every integration command is a
recognized no-op, the commands still run. Comment-only commands and lines
containing only `true`, `:` or `exit 0` count as no-ops, including when
followed by a shell comment. Admission,
completion records, landing reports and requests describe that as task-only
verification without a combined-tree proof. To require both for unattended work, set
`require_unattended_integration_gate = true` at the top of `factory.toml`.
Auto, watch and automatic resume after reload then require an approved check
in `PLAN.md` or a repository gate with integration scope or no scope.
Task checks, setup, witnesses and recognized no-op commands do not qualify.
A saved feedback answer without a recorded combined-tree proof needs a named
manual resume. Naming a plan manually still allows task-only verification.

The model announcement includes the plan's automatic task count,
dependency waves, task and integration check counts, and how many of those
checks use whole-checkout inputs. It counts grouped duplicates and checks
with automatic fixes, and flags commands shared across tasks. It also shows
the configured concurrency and correction limits and the maximum number
of intermediate sweeps for the remaining tasks before retries or amendments.
These are plan totals for one pass. Reuse, retries and resumed work change
how many commands run. For tracker work, the item reader is asked to choose
the cheapest meaningful baseline because every task must pass it.

Completion and delivery reports show elapsed milliseconds for this run after
admission. Role turns include tools and retries. Gate command time, gate slot
wait, checkout scans, declared input reads and proof lookups count completed
operations in the run. Parallel and nested work overlaps, so the totals need
not add up to elapsed time. The local journal records `run.timing` even on
failure, including regular-file bytes in top-level checkout scans. A resume
starts fresh totals.

During task execution, the Now view shows completed checkout scans, declared
input reads, proof lookups, gate commands, slot wait and reused checks as
of the last checkpoint save. These totals can overlap and exclude work still
in progress. They refresh on existing saves without adding writes.

Whole-checkout proofs still read every relevant file, even on cache hits.
After opening a regular file asynchronously, Makina reads it inline if the
file and one extra byte to detect growth fit in 4 KiB. Larger reads stay
asynchronous.
A scan hashes up to 32 files at a time. Each checkout or declared input scan
reuses its own read buffers, up to 64 KiB per active reader. Whole-checkout
scans process sorted paths in groups of 2,048 so completed file digests can
be released as the scan advances. If a declared input cannot be read,
the host cancels the other hashes in that scan. For glob inputs such as `src/**`, task and plan
sweeps with read-only observers share file hashes between the baseline
checkout scan and the first lookup, and between each command’s checkout
scan and the next input read. Acceptance expands the inputs afresh and
shares those new hashes with its checkout scan. Each reuse checks file
identity, mode, size and timestamps. Ignored inputs are read separately.
A final `**` needs only one directory walk because each matched directory
already includes all its descendants. Checks with overlapping inputs share
matching glob expansions and regular file validation until a command can
write. Checks reuse the sorted, encoded glob
matches even when literal files sort between them. Interleaved groups with
more than 100,000 entries in either group use a fresh sorted union.
Acceptance reads the inputs afresh. The benchmark’s `inputEntries` counts
paths processed across all lookups and revalidation reads in a sweep. Broad
globs still require a directory walk and can cost more than a whole-checkout
lookup. If the checkout covers all dependencies, omitting `inputs` avoids
that extra walk. Include ignored dependencies explicitly when needed.
Makina collects untracked paths in the same Git status call, so an existing
proof for a checkout with untracked directories may need one fresh run.
Declare `inputs` only when they cover every input that can affect the check.
To measure a two-task run from admission through landing, run
`bun test ./packages/opencode/test/factory.bench.test.ts` at the repository root.
It uses scripted roles and 2,000 extra tracked files. CI allows up to 16 checkout
scans and 260 Git calls, plus six Git calls per role on Linux for bubblewrap
preparation (284 total). Compare the time in each stage with the checkout scans
and gate commands recorded during the run.
`gitCommandsByName` counts Git calls by subcommand so you can track repeated
queries separately from changes in command duration.

To measure the difference between proof scopes, run
`bun test ./packages/core/test/verification.bench.ts` at the repository root.
It runs five checks on 2,000, 20,000 and 100,000 tracked files plus 100
untracked files. It compares individual file inputs, `src/**`, overlapping
inputs (a different file per check, both outside and inside the sorted range
of glob matches), whole-checkout inputs and shared setup. It reports scan stages, cache hits and elapsed time for
each sweep and its commands. Both the benchmark and the journal’s
`checkout.snapshot` records separate time spent in Git (`gitMs`), preparing
and sorting paths (`pathsMs`), reading and hashing files (`readMs`), and
framing entries including nested repositories (`frameMs`). For 2,000 files,
the `settled` sweep repeats the whole-checkout test with older file timestamps.
This isolates the extra work Git can do when file and index timestamps match.
Compare `warmMedianMs` for the same scope and
checkout size on the same machine. It also runs two independent 20,000-file
checkouts concurrently and reports each checkout's time and the elapsed time
for the pair.
The benchmark checks scan stages and cache hits on every sweep. It also
measures how many promises the worker pool retains near the end of a
synthetic 100,000-item scan.
The first sweep of each kind starts cold. It also times hashing `src/**` and
looking up review evidence for a check no architect requested. Makina skips
reading those inputs when neither the memory cache nor the stored proofs have
a candidate for that check in that checkout. A candidate still needs a full
match against the current inputs.

Successful results are cached in a bounded in-memory cache and persisted in a
bounded store under the state home (`proofs/`), so a plugin reload or restart
reuses them; the cache is shared across developer and architect `makina_verify`
requests (which run checked, like host sweeps), host verification, and reviews of
the same checkout. Failures, cancellations, and runs whose inputs change during
execution are never cached. A stop during a cache lookup leaves the saved
proof intact. A stop during the final input check prevents the new proof
from being saved. A check marked for intermediate landings can
satisfy the same named final check when the inputs and execution settings
match. An omitted scope means integration. Proofs saved before setup sequence tracking
run again on first use. Retries and resumes rerun only the
proofs whose inputs changed. Before accepting a checked sweep that shares a
checkout snapshot, makina verifies it again on disk. When the last command
ran afresh, all observers are read-only and no declared inputs need another
read, the scan after that command verifies the baseline. A final cache hit,
declared input revalidation or a writable observer requires a separate
acceptance scan. If the checkout changed,
the last gate's row in the Now view changes to failed. Makina also rechecks
declared inputs, including ignored files and inputs of cached gates, before
accepting the sweep and after rerunning failed gates. If a later command
changes a passed gate’s inputs, even when that command fails, the affected
gate fails and the host skips automatic fixes and architect corrections.
Preflight checks, witness constraint checks, replayed task gates and the
second run of a failed plan gate skip the proof cache. Each command still runs.
The host confirms eligible failures in their original order in one fresh pass.
Checks in that pass can reuse the last successful setup under the same rules.
Fresh checks can share a checkout snapshot between commands when the preceding
check verified the checkout was unchanged and observers are read-only.
Under the same conditions, each setup command starts from the preceding
verified snapshot. Makina reads the checkout again after every setup command
and checks shared Git state on both sides. Gates validate declared inputs
after setup, after the command and once more
before the sweep passes. Architect actions and the witness command
itself may write files in their disposable checkout.

While a gate runs, its live preview shows the latest nonempty line at most
once a second. A carriage return replaces that line. For long lines the
preview keeps the newest 160 characters, including a leading ellipsis.
This display limit does not shorten the evidence saved for the gate.

Makina runs gate, setup, witness and fix commands in Bash with `pipefail`.
If `bun test | tee /dev/null` fails its tests, the pipeline fails even when
`tee` succeeds. Handle expected failures explicitly with `||`. A nested
shell or script controls its own exit status. Use `bash -o pipefail -c`
for a nested Bash pipeline, or write the pipeline directly in the check.
Proofs saved before this change run again.

### Gate fixes

Developers and reviewers have no shell, so a failure that a command corrects
(formatting, an import order, a generated file) would otherwise cost a model
turn to correct by hand, or, at the plan tier, a whole automatic repair. A gate
may therefore name the command that corrects it:

```toml
[[gates]]
name = "format"
scope = "task"
command = "cargo fmt --all -- --check"
fix = "cargo fmt --all"
```

An approved `checks` entry in a task packet or in `PLAN.md` accepts the same
`fix` key; `setup_checks`, `preflight_checks` and execution witnesses refuse it,
because they judge no work.

A task must be able to pass each of its checks by editing only its `touches`.
A developer renaming a file needs both its old and new paths in `touches`.
The same rule applies after a stop saves the rename in a commit, regardless
of Git's `diff.renames` setting.
A format check follows module declarations into the files they pull in and a
package-wide lint judges every file of the package, so the plan guide, the
planning contract and every plan amendment packet tell the author to run such
a check on the baseline, and then to add every file it fails on to the task's
touches or to scope the command so it cannot reach them.

- Only the host runs a fix, and only when the gate's own command exits with a
  failure during task acceptance or the final plan gates. A failed setup or a
  command that never started, timed out or was terminated receives no fix.
  `makina_verify` only suggests leaving a fix to the host for an eligible
  command failure. It never runs the fix itself.
  Each gate's fix runs at most once per sweep. If any gate violates the
  checkout or input rules, the host skips every fix and architect correction
  for that pass, including fixes for earlier failures.
- After a fix the sweep starts again from its first gate, so every gate judges
  the tree the fix left; a gate that still fails is an ordinary failure.
- On a task, the fix's edits are part of the work: the independent review reads
  them in the task's diff and they land with it. A fix spends no gate
  correction and no retry. A fix that changes a file outside the task's
  `touches` is refused even if the command fails or is interrupted. The host
  undoes the out-of-scope changes, including edits to files an architect
  already changed. It restores staged and working versions separately and
  keeps untracked files untracked. If cleanup cannot be verified, the host
  leaves the checkout for recovery and commits nothing from it. After a
  successful cleanup, the task goes straight to an
  architect with the refusal instead of spending developer corrections and
  retries. Scope a fix to what its gate checks.
- On the final plan gates, the host commits the fix's edits on the plan branch
  (`chore: apply the approved fix of gate '<name>'`) before the sweep starts
  again, and they land with the plan.
- A fix that exits non-zero, moves HEAD, changes shared Git state (config,
  hooks) or changes a plan record fails its gate; on the final plan gates the
  plan checkout is returned to the commit the sweep was judging. The host
  records on the run that a fix is under way before it runs one there: when the
  run ends or is stopped before the fix's changes are committed or removed, or
  the host cannot remove them, nothing more is committed in that checkout, and
  the next run returns it to that commit before it does anything else there, or
  refuses with the commit and the commands when the plan branch holds anything
  else. A refused fix
  on a task is never returned to a developer, who runs no fix and cannot change
  one: it is a blocker for an architect.
- `makina_verify` never runs a fix. A role that requests a failing check with a
  fix is told the host corrects it, so it neither corrects it by hand nor
  reports it as a failure.

### Role confinement

Every factory role session Makina starts on OpenCode (developers, reviewers,
task and integration architects, plan amendment and repair architects) may
write only inside its own checkout: the task worktree, the integration
worktree, a disposable review checkout, or, for a repair architect, the main
working tree it repairs. The rest of the repository is read-only to it: your
main working tree, every other worktree, the factory state under `.makina/`,
and Git's shared objects and refs. A repair architect in your main working tree
is the one exception to the Git rule: its shell may commit and update refs, which
it needs to land a repair, while its file tools never write Git's own directory.
This keeps a role from, for example, copying
amended plan records into your base-branch checkout, which would make the next
`/makina-implement` refuse the uncommitted plan records. The main chat and your own shells are
never confined.

Three mechanisms enforce it:

- **File tools.** The `edit` and `write` tools refuse a path inside the
  repository but outside the role's checkout, with `refused: <path> is outside
  your checkout <checkout>`. A path is judged where the system would open it:
  symbolic links are followed, a `..` is read both as text and as a step from
  the target of the link before it, and on OpenCode a leading `~` is your home
  directory. On OpenCode the same refusal covers every file a `patch` names
  (added, updated, deleted, and both ends of a move) before any of the patch is
  applied; a patch holding a marker line makina does not know is refused whole.
  They also refuse every path inside the shared Git directory (`.git`, or
  wherever a separate Git directory keeps it), with `refused: <path> is inside
  the shared Git directory <directory>`, so only Git writes it, and every file
  that decides which Git configuration is read in the role's checkout, with
  `refused: <path> decides which Git configuration is read in your checkout
  <checkout>, which edit and write tools never change` (see below). They also
  refuse host configuration, with the words [Host configuration](#host-configuration)
  gives. This needs nothing installed.
- **Tools that leave the role's session (OpenCode).** No role starts a
  subagent, schedules a prompt, moves its session to another directory,
  creates or removes a worktree, generates an image or opens or types into a
  terminal of the terminal UI: the architects' rules deny `subagent`,
  `opencode_session_move`, `opencode_schedule_create`,
  `opencode_worktree_create`, `experimental_image_generate`,
  `tui_open_terminal` and `tui_write_terminal`, and the adapter refuses each of
  them and `opencode_worktree_remove` with `refused: a factory role never calls <tool>:
  it works in its own session and checkout alone, where its sandbox, its
  environment and its write confinement hold`.
- **Shell commands.** The description here is Linux's; on macOS Seatbelt enforces
  the same view, with the differences [On macOS: Seatbelt](#on-macos-seatbelt)
  lists. With bubblewrap (required on Claude Code, see
  [Recommended: bubblewrap](#recommended-bubblewrap)), each role shell command
  runs as `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --ro-bind <repository>
  … --bind <checkout> … --ro-bind <shared Git directory> … --bind <checkout's Git
  directory> … --bind <build directory> … --bind <toolchain> … --tmpfs <TMPDIR>
  … --ro-bind <the files that decide its Git configuration> … --ro-bind-try
  <its sparse patterns file, and the host configuration at its root> …
  --die-with-parent -- <shell> -c <command>; exit $?`: the whole filesystem is read-only,
  and the only writable trees are the role's checkout, its Git directory, its build
  directory, the writable trees of the plan's declared toolchains, and a private
  tmpfs over its `TMPDIR` scratch. A toolchain's bin directory and a pinned host
  program stay read-only wherever they lie in one of those trees, so a role cannot
  overwrite a program the host runs, and Bun's install cache (`~/.bun/install`, or the
  directory `BUN_INSTALL_CACHE_DIR` names) is
  read-only, since roles do not install dependencies. Every directory inside a writable
  tree that lies above such a read-only path, or above a masked one, is bound onto itself
  (`--bind <directory> <directory>`), which makes it a mount point the role can neither
  rename nor remove: a role cannot move it away and build its own tree at the old path,
  where the host would read the role's files. A rename or a hard link across such a
  directory fails as across any mount. A Claude Code role does not start
  when one of those writable trees is the filesystem root, holds the home directory or
  holds Makina's protected state or plugin code, and the refusal names that tree. For a linked worktree the shared Git directory (`.git`, or
  wherever a separate Git directory keeps it) stays read-only, and only its own
  Git directory (`.git/worktrees/<name>`) is writable again; a write to the shared
  directory fails with `Read-only file system`. Git still reads history, objects
  and refs and updates the checkout's own index, so `git status`, `git diff` and
  `git log` work (with Git's optional locks off, as in every gate, so a status or
  diff never takes the checkout's `index.lock`), while `git commit`, `git stash` or any other write to shared
  objects or refs fails, as the host owns those. A repair architect in a main
  working tree is the named exception: its shared Git directory stays writable
  (through its checkout when it lies inside it, or by its own bind when it is
  separate), so `git commit` and ref updates work there, while its file tools
  still refuse it; the repository's `config` file and `hooks` directory are
  read-only to that shell, so `git config`, `git remote add` and `git branch
  --set-upstream-to` fail there and it changes no hook. It cannot create,
  change, remove or move `commondir` or `config.worktree` in that directory
  either. On macOS the sandbox refuses those paths whether or not they exist.
  On Linux, bubblewrap holds only what exists, so before the role starts makina
  makes an empty `config.worktree` file and an empty `hooks` directory there when
  they are missing, and it leaves anything already at those names as it is; it
  never makes `commondir`, which the host's own Git runner refuses to run under
  (`refused: <.git>/commondir names another directory as the one whose
  configuration Git reads in <working tree>, and Git writes no such file into a
  working tree's .git directory; makina starts no Git there: remove
  <.git>/commondir and run again`), so one that appears there is held only from
  then on and stops the host's Git.
  A linked checkout's role cannot write the files that decide which Git
  configuration is read there: its `.git` file, and `commondir` and
  `config.worktree` in its own Git directory, held read-only by both sandbox
  mechanisms, and its own `info/sparse-checkout` patterns file. The role writes
  the rest of its own Git directory, as Git must.
  Writes elsewhere, including `/tmp`, system directories and caches outside those
  trees, fail with `Read-only file system`; a write to `TMPDIR` never reaches the
  host. Bubblewrap is started by the role's shell, never `exec`ed in its place, so
  it dies with that shell rather than with whichever host thread forked it; a
  sandbox exec'ed from OpenCode's parallel shell calls was killed mid-command and
  left Git's `index.lock` behind. The shell cannot see other processes, and the network is unchanged. On
  OpenCode the environment is unchanged too. On Claude Code the shell runs with
  exactly the role's recorded environment: yours without `CLAUDECODE`, `CLAUDE_*`,
  `ANTHROPIC_API_KEY`, `CDPATH` and `OLDPWD`, under the role's own variables and its
  `TMPDIR`. Bubblewrap reads them from a private file (`--args <descriptor>`), so no
  value appears on a command line.

On OpenCode, without a sandbox (bubblewrap on Linux, Seatbelt on macOS) the shell is not sandboxed. Instead Makina
fingerprints the main working tree (HEAD plus staged, unstaged and untracked
files; ignored paths such as `.makina/` are not covered) before and after each
role shell command; when it changed, the command fails with the same `refused: …`
message after it ran. An OpenCode role is told to restore what it wrote itself.
A HEAD that moved while the command ran counts as a change: the command is refused the same way, and nothing is reverted. This detects rather than prevents,
and cannot see ignored paths or other worktrees, so a missed restore can leave changes in your checkout.
Uncommitted plan records block the next run. A Claude Code role does not start without its sandbox (bubblewrap on Linux, Seatbelt on macOS), so it never runs an unsandboxed shell.
A role whose directory is not a Git checkout cannot have its confinement
resolved, so that role session fails to start.
A repository whose Git directory is separate from its working tree (`git init
--separate-git-dir`) must record that working tree in `core.worktree` (`git config
core.worktree <main working tree>`): Git records no main working tree for such a
repository otherwise, so its linked roles refuse to start, naming the separate Git directory,
and nothing is guessed. On OpenCode without bubblewrap, a
write a role makes to that main working tree is detected after its command runs,
not prevented: the command fails with the refusal, and the role's file stays
written, so that role must restore it.

Every developer, reviewer and architect is confined
further, to its own checkout and nothing else (planning roles read the repository and have no shell), so a run spends no
tokens wandering into Makina's code, OpenCode's database or logs, other
projects or your home directory:

- **File tools.** `read`, `grep`, `glob`, `edit`, `write` and, on OpenCode,
  `patch` refuse any path outside the role's checkout,
  judged as above, with `refused: <path> is outside your checkout <checkout>;
  this role reads, searches and writes only its own checkout, so work from your
  packet and the files in it`. A glob pattern
  is judged by its static directory, so `../**` or an absolute pattern
  elsewhere is refused too. On Claude Code an allowed call runs on the
  absolute path that was judged, and a path or pattern that could be read as
  another one is refused by name: one that starts with `~`, has white space
  around it or at the end of its absolute form, or holds a NUL byte
  (`refused: <tool> path "<path>" starts with ~, so a tool could read it as
  another path than the one judged; name it by its exact path, starting with
  ./ or /`). A `Read` of a screenshot's name, one ending in ` AM.png` or
  ` PM.png`, is judged under both names Claude Code may open: the one named and
  the one with the other space (plain or narrow) before AM or PM, which it opens
  when the first is missing. OpenCode expands a leading `~` and judges the
  path it names. The
  one exception on OpenCode is its own saved tool-output directory, so a role
  can page through a truncated result. The role's rules also carry OpenCode's
  `external_directory` deny.
- **Shell commands.** Where a role has a shell, it runs as `bwrap --ro-bind / /
  --dev /dev --unshare-pid --proc /proc --tmpfs <home> --tmpfs /tmp … --ro-bind
  <~/.gitconfig> … --bind <checkout> … --ro-bind <shared Git directory> …
  --bind <build directory> … --bind <toolchain> … --die-with-parent -- <shell>
  -c <command>; exit $?`: system directories stay visible but read-only, and your home, `/home`,
  `/root`, `/tmp`, `/var/tmp`, `/mnt`, `/media`, `/srv`, `/run/user` and the
  repository's main working tree are empty, and only the checkout, its Git
  directories, its `TMPDIR` build directory, your Git configuration, the trees
  its spawn names readable (a plan amendment architect reads the blocked task's
  worktree) and the plan's declared toolchains are bound back. A declared
  program keeps the tool root of its directory and of its link's target
  (`~/.cargo` for `~/.cargo/bin/cargo`, but only `~/.local/bin` itself for
  `~/.local/bin`) and its known data homes (`RUSTUP_HOME` for the rustup
  proxies, `GOPATH`, `GOCACHE` for Go's build cache, `BUN_INSTALL`, `NVM_DIR`,
  `NPM_CONFIG_CACHE` for npm's cache). A run without declared toolchains (an older
  plan, a repair) keeps every home `PATH` entry's tool root and those homes.
  A tree that is, holds or lies inside
  OpenCode's, Makina's or Claude Code's own directories, the plugin's code or
  the repository is never bound. A toolchain tree that holds the Bun interpreter
  running the role hooks, or a `claude` launcher on the role's `PATH`, stays
  writable except that program and its directory, which are bound read-only, so
  no role command can replace the hook program while the tree's caches (Bun's
  package cache, for example) remain writable. The shell has its own process
  namespace, so no other process's files are reachable through `/proc`. When Git in the
  checkout signs commits or tags, the shell also keeps what signing needs: the
  GnuPG home and the agent's `/run/user/<uid>/gnupg` socket directory for
  OpenPGP, or the `SSH_AUTH_SOCK` socket and the signing key file for SSH.
  On OpenCode, without a bubblewrap that can create a process namespace, the shell
  keeps the plain write confinement above instead, so an architect never loses its
  shell; a Claude Code architect does not start without it. Its file tools stay
  confined either way.

#### Host configuration

OpenCode and Claude Code load settings, programs and code from certain names in
a checkout: `.opencode`, `opencode.json`, `opencode.jsonc`, `.claude`,
`.agents`, `.mcp.json` and `.worktreeinclude`. A file of one of those names, or
anything under a directory of one, at any depth and whatever the case of the
name, is host configuration. The rule: no factory role creates, changes,
removes or renames it, and a person does; a read is never refused. `AGENTS.md`
and `CLAUDE.md` are not host configuration, and neither are the files of a
Claude Code plugin (`.claude-plugin`, `.lsp.json`). Every role packet that gives
a role a checkout says so, and that the empty, read-only entries of those names
the host may put at its checkout's root are the host's and are not to be
reported.

A plan whose pending task `touches` such a path is refused before any role runs
(the plan authoring contract above). Beyond that, the rule is held
four ways, and what none of them holds is judged by the host where it takes a
role's work in.

- **File tools.** `edit`, `write` and, on OpenCode, `patch` refuse a creation, a
  change, a removal or a rename onto such a path, judged where the system would
  open it, with `refused: <path> is host configuration (<name>) in your checkout
  <checkout>: OpenCode or Claude Code loads settings, programs or code from it,
  so no factory role creates, changes, removes or renames it; a person makes
  that change`. On Claude Code a role's Bash command is also screened: one that
  names such a path in a redirection's target, or among the words of a command
  that runs `cp`, `dd`, `install`, `ln`, `mkdir`, `mv`, `patch`, `rm`, `rmdir`,
  `rsync`, `tee`, `touch` or `truncate`, is refused early with that sentence,
  followed by `; Bash may read it in a command that redirects no output to it
  and runs no program that writes or removes what it is given, where a command
  ends at an unquoted ;, &&, ||, |, & or new line`. The screen is an early
  refusal and no rule: it sees no write by an interpreter, an editor that writes
  in place, Git, a build tool or a package manager, and no path computed at run
  time or named by a script the command runs.
- **The sandbox on macOS.** Seatbelt refuses every write to a path that has one
  of the names as one of its own segments, inside any tree the role may write,
  whether or not the path exists.
- **The sandbox on Linux.** Bubblewrap can only hold what exists, and only the
  names as spelled above. So an entry of those names at the root of the role's
  checkout that exists is bound read-only,
  which the role can neither change, remove, move nor add to, in a linked
  checkout and in your own working tree alike. In a linked checkout makina made
  for a role, makina also makes, before the role's session is created, empty
  `.opencode`, `.claude` and `.agents` directories at its root, which stay for
  the checkout's life and which Git does not show, so those exact names are
  kept from being made; and, on OpenCode, empty
  `opencode.json` and `opencode.jsonc` files (mode 0444) there for as long as a
  role's command runs, which Git shows as untracked meanwhile. The last command
  to end removes the files makina made when they are still empty, a name you
  have is left as it is, and the next preparation sweeps files a killed host
  left, an empty regular file of mode 0444 and nothing else. Nothing is ever
  made in your own working tree.
- **The host's judgement.** A role's shell on Linux can create a `.mcp.json` or
  a `.worktreeinclude` that does not exist at its checkout's root, and can
  create, change, remove or rename any of the names below the root, whether or
  not it exists; a repair architect commits on your branch; and a role on
  a system without a sandbox is held by its file tools alone, so the host asks
  of the work it takes in, at any depth and with a rename counted at both of its
  paths, whether it changes host configuration; each refusal ends with `<paths>
  is host configuration, which OpenCode or Claude Code loads settings, programs
  or code from, so no factory role changes it and the host takes in no change of
  it; a person makes that change`, naming the first eight paths and counting the
  rest:
  1. A task's gates, for a developer and for an architect that took the task
     over, whatever its `touches` claim, against the review baseline, committed
     or not: `Changes to host configuration are refused: <that sentence>. Undo
     them: restore each path to what the task started from, in the index and in
     any commit you made; if the task cannot be done without such a change,
     report that as a blocker.`
  2. Landing a task: `refused: task <id> branch <branch> at <oid> changes <that
     sentence>; refusing to land the task; the plan branch is unchanged`.
  3. A plan gate correction, and a feedback round's answer: `the architect
     changed host configuration: <that sentence>; a correction may only change
     project files`.
  4. The plan branch, before any final plan gate runs, against its merge base
     with the base branch. It stops the run, `stopped safely before the final
     plan gates`, with `reason: refused: plan branch <branch> changes <that
     sentence>; no gate was run and nothing was landed or delivered, and the
     plan branch is preserved. To go on, take the change out of the plan branch
     (in <integration checkout>: for each path, git checkout <merge base> --
     <path> when the base has it, git rm -- <path> when it does not; then git
     commit), make the change yourself on <base branch> if you want it, and run
     the plan again`. With more than eight paths the text also names the command
     that lists every changed path. It is a stop and not a failure: no automatic
     repair starts, every task stays landed on the plan branch, and the next
     start goes on from the final plan gates.
  5. A repair pass: `The repair committed a change of host configuration on
     <branch> (<oid>..<oid>): <that sentence>. Remove it with a new commit that
     restores each path to what <oid> held; nothing else of the repair is judged
     until it is gone.`

The limits, stated as limits:

- On Linux the sandbox does not hold a `.mcp.json` or `.worktreeinclude` that
  does not exist at the checkout's root, nor, on Claude Code, an
  `opencode.json` or `opencode.jsonc` that does not, and it holds nothing below
  the root: a role's shell there can create, change, remove or rename any of the
  names below the root, whether or not it exists, and the host's judgement then
  refuses to take that in. In your own working tree, where a repair
  architect works, makina makes no entry at all. There the file tools' refusal
  and the host's judgement stand.
- On Linux a name at the root spelled in another case (`.OpenCode`,
  `OPENCODE.JSON`) is not held by the sandbox on a file system that tells the
  two apart; the host's judgement, which folds case, refuses to take it in.
- On macOS a role's shell can rename or move a plain directory that holds host
  configuration below it, never onto one of the names (`mv pkg pkgX` where
  `pkg/.claude/` exists), which takes that host configuration away from its path
  and puts it under another. That can never put one of the names at the
  checkout's root, and the host's judgement refuses to take in the result,
  naming both the path that went and the path that came.
- Without a sandbox (OpenCode on a system with neither bubblewrap nor Seatbelt)
  the shell is held by nothing but the host's judgement, after the command.
- The host never judges a file Git ignores, a change a role made and undid
  before the host looked, or your own uncommitted changes.
- The judgement of the plan branch covers a plan branch only: a request an
  earlier version delivered whose branch already changes host configuration is
  covered by the feedback-round stop of [Delivering a plan as a pull or merge
  request](#delivering-a-plan-as-a-pull-or-merge-request).

Confinement is a guardrail against a model working in the wrong place, not a
security boundary: every role keeps the network, and planning roles keep web
fetch and search.

## Delivering a plan as a pull or merge request

With `[delivery]` set to `kind = "pull_request"` a finished plan is not landed
on the base branch. Once every task landed on the plan branch, the final plan
gates passed and the plan's completion is recorded there, makina:

1. checks the base checkout again, as a local landing does: it must be on the
   base branch and at the run's base (your uncommitted changes there are not
   looked at), and the plan branch must end in the commit the final gates
   accepted;
2. reads the request the run already records, when it records one: a request
   that is merged, or that was closed without anyone being told (see
   "Following the request" below), ends the delivery here, before any fetch or
   push;
3. fetches the remote's base branch, to count the commits of the run's base
   that the remote does not have yet;
4. looks for an open request from the plan branch, preferring the lowest
   request number targeting the configured base. A recorded open request takes
   precedence. If the selected request targets another branch, delivery stops
   before pushing and names both branches. Otherwise it pushes the accepted
   commit to the remote named by `delivery.remote` as the plan branch (`plan/<slug>`);
5. rechecks the pull request (GitHub, Azure DevOps) or merge request (GitLab) open from that
   branch, or opens one against the base branch, titled like the local
   landing's commit, its body naming the plan, the landed tasks, the gated
   tasks skipped and the final plan gates passed, each gate's name and command
   as code on one line (no `@name`, `#12`, `!12` or `GH-12` in a plan's or a
   task's title notifies, links or closes anything), and a draft when
   `delivery.draft = true`;
6. confirms the returned request is open against the configured base, then
   saves the run in `review` with its number, URL, branch and head;
7. removes the plan's checkout and its build output, and reports
   `delivered: plan <slug> — ...; it lands on <base> when the request is
   merged`.

Nothing is merged: the base branch and the local plan branch stay as they
are. The dashboard shows the run in review with its request, and the run
lands on the base branch only when the request is merged.

**The tracker item is named.** When the plan was read from a tracker item
(`[source]`), the request's body has a line `Tracker item: <key> <link>`. For
a Jira issue the key also ends the title, as in `chore: land plan 0007-export
(ABC-12)`, which is how Jira links a pull or merge request to its issue. The
item's own title is never copied, and no closing keyword is written: makina
applies the configured tracker update once every plan of the item is complete.

**Nothing is kept while a request waits.** A request can wait for days, so a
run in review holds nothing its request lacks. Once the request is open, the
pushed branch is the work: the plan's checkout and build output are removed,
and the local plan branch and the run's record stay. No role session and no
process waits for a review either. The run ended at the delivery, and each
later look at the request is a short read by the host, from `/makina-watch` or
`/makina-implement <slug>`. Whatever a look calls for (a feedback round, a
second delivery, a landing) gets a fresh checkout of the plan branch and, where
roles are needed, fresh role sessions.

The checkout is kept, and the log says why, only when removing it could lose
something: it has uncommitted changes, it is not on the plan branch, or the
branch is not at the delivered commit. A removal that fails is logged and
never changes the delivery's outcome.

**Changing delivery settings.** A saved request belongs to its original
forge, API endpoint, repository (including the Azure project), and Git push
and fetch addresses. A change to any of these, or a switch to local delivery,
blocks follow-up and resume. Restore the original settings and remote to
continue. Service tokens and HTTP credentials in Git URLs can rotate.

Older checkpoints lack `delivery.destination`. Makina refuses to follow
them and reports the current destination digest. Stop the watch, let the
run finish and back up its `state.json` outside the state directory. Verify
the original request, branch, head and all destinations against trusted
records. A request number or link alone cannot establish ownership. Only
after verifying a match, add the reported digest as the `destination` string
inside `delivery`, keeping the file private. Never replace an existing digest.

**Following the request.** A delivered run waits in review.
`/makina-implement <slug>` on it looks at the request once, and starts a run only when a trusted reviewer asked for changes: a feedback round, below.

- **Open:** nothing changes. makina says so, and names a conflict with the
  base branch for you to resolve on the forge.
- **Changes requested** by a reviewer the forge says belongs to the
  repository: a feedback round answers them, as a background run (see
  "Feedback rounds" below).
- **Closed without a merge:** the run is stopped with that cause the first
  time makina sees the close: at a look, at the next start of a run that was
  already stopped, or at the delivery itself, which then pushes nothing and
  opens nothing. Its plan branch and its delivery record are kept, and the
  record says the close was seen. From then on `/makina-implement <plan>`
  looks at the request again: if it is still closed, the plan is delivered as
  a new request, from a fresh checkout of that branch and without redoing a
  task; a request reopened meanwhile is used again, and one merged meanwhile
  lands the plan. Only you do that: the watch and a bare `/makina-implement`
  leave such a plan and say once why.
- **Merged:** makina checks that the request was merged into the base branch
  of the settings, fetches the remote's base branch and checks that it holds
  the merge (the merge commit the forge names or, where it names none, the
  request's head or its changes among the newest 200 commits of the base's own
  line), and moves your local base branch to it: by a fast-forward, or, when
  the local base holds commits the remote did not have (the commits the
  request carried), by a move past them once each one is proven to be part of
  the merged request. Then the plan is recorded as landed and its branch and
  worktrees are removed. A plan branch that holds commits the merged request
  never got is kept, and the report says how many are on it. A merge commit, a
  squash and a rebase all land.

Nothing changes, and the plan stays in review with the reason reported, when
the base checkout is on another branch, when a file the move changes holds an
uncommitted change of yours (the reason names the files), when the move past
your merged commits would unstage a staged change, when the
local base holds a commit the merged request does not, when another plan's run
is live, when a stop was requested, when the request was merged into another
branch than the base, when the remote's base does not hold the merge, or when
the base checkout left the judged commit while it was moved. A forge or a remote that cannot be
reached during the look is reported as a refusal that names it, never as an
outcome of the run. A plugin reload never resumes a run in review.

**Feedback rounds.** If an open request changes target, makina refuses to read
feedback until the request targets the configured base again. A reviewer
counts when the forge says they may write to the repository: on GitHub, the latest decisive review of an owner, a member or
a collaborator with write or admin access asks for changes (one who may only
read does not count, nor does a bot); on GitLab, an active member at Developer
or above left a discussion unresolved; on Azure DevOps, which cannot say who
may write, only a comment by a sign-in name in `azure.reviewers`, in a thread
that is still unresolved (`active` or `pending`; see
[Azure DevOps](#azure-devops)). A comment alone starts nothing. makina asks
GitHub or GitLab what each person who wrote since the last answered round may
do, at most 20 people a look: first those who ask for changes, then the
others, oldest feedback first (on GitHub only owners, members and
collaborators are asked about; on GitLab everyone who wrote). When more people
wrote, nobody's feedback is passed over: a round still starts for a request by
a reviewer who was asked about, and it is recorded as answered only up to the
first feedback by a person not yet asked about, so the next look reads on from
there; a request that stands past that point is answered by a further round,
which counts toward `caps.review_rounds`. The look fails, and no round starts,
when the forge cannot answer that question, when more than 20 people ask for
changes and none of the 20 asked about may write, or when the oldest unread
feedback is by a person past the limit.
`/makina-implement <slug>` then starts a feedback round: a background run,
admitted without a readiness proof because every task has landed.

On GitHub, each look checks every page of reviews and comments. When GitHub
confirms a page is unchanged, makina reuses its contents. It reads a full last
page again to find a new page even when the existing reviews have not changed.

Each look remembers the event IDs it handled at the last timestamp. A later
review or comment with that same timestamp can still be read, even after a
restart. Older records with only a timestamp keep their previous meaning
and skip that entire timestamp. If more than 4,096 events share a timestamp,
the look refuses to advance and leaves the feedback for a person.

Before starting an architect or rerunning gates on a saved answer, makina
checks that the request is open against the configured base and that both
the forge and Git still show the delivered commit on the request branch.
A missing or moved branch stops the work before it spends another round.

1. One architect, in a new session, works on the review notes in a fresh
   checkout of the plan branch. The notes reach it only as quoted data, at
   most 2,000 characters a note and 24,000 in all. Each round takes the oldest
   notes that fit, at most 50. When more remain, the notice says how many.
   After the push, the next look checks that changes are still requested
   and leaves out the notes already answered, even after a restart. Each
   batch spends one round of `caps.review_rounds`. If an unfinished batch
   would need to remember more than 4,096 answered notes, the look refuses
   and leaves the remaining feedback for a person. A note is never an
   instruction.
2. makina refuses work that moved the branch, changed plan records or
   changed nothing, and commits the tree the architect left. A fresh
   read-only reviewer judges that commit's diff, and only an acceptance with
   no finding keeps it. A discarded answer is tried once more, by a second
   architect that is told why. A reviewer whose session was lost, or that gave
   no verdict, is replaced by a fresh reviewer of the same answer, up to three
   times.
3. The final plan gates run on the answered tree.
4. makina checks the request again and pushes exactly the commit the gates
   passed on. Git accepts the fast-forward only from the expected branch tip.
   If the answer already reached the branch, makina can finish recording it.
   One comment on the request names the
   commit and whose notes it answers; it never quotes a note back. makina
   keeps the id of each comment it posts on the request, so a later round
   never takes one for a reviewer's note.
5. The run rests in review again, with the round counted and its feedback
   recorded as answered, and its checkout is removed again.

`caps.review_rounds` (default 5) bounds the rounds of one request. A round
never ends as a failure, so no automatic repair starts for it:

- **No accepted answer** after two attempts: the run stops and says why on
  the request. Nothing was pushed, the plan checkout is back at the delivered
  head, the round is counted and its feedback stays unanswered. Running the
  plan again rests it in review, where the next look finds the same feedback.
- **The final gates refuse the answer:** the run stops with the reviewed
  answer kept on the plan branch, unpushed. Auto mode and the watch leave
  the answer for you. Run `/makina-implement <slug>` to retry the gates and
  push the answer if they pass.
- **The push is refused,** for example because someone pushed to the
  request's branch: the run stops with the gated answer kept. Running the
  plan again repeats the checks before trying to push. If the branch moved
  intentionally, review the saved answer and resolve the feedback by hand.
- **The delivered branch already changes host configuration** (an earlier
  version delivered it; see "Role confinement"): the round stops, and does
  not fail, so no automatic repair starts. Nothing is pushed, the round's
  answer is discarded and the request stays as it was. Merge the request
  yourself if you want the change, after which resuming the plan lands it, or
  close it.
- **The rounds are spent:** the run stops and posts one comment on the request.
  A named resume retries a refused comment and skips one already recorded for
  that limit. Answer by hand or raise `caps.review_rounds` and resume.
- **You stop it** (`/makina-stop-plan`, `/makina-stop`) before the gates
  passed: the round is discarded, uncounted, and the plan rests in review
  with the same feedback waiting and no checkout. A stop after the gates
  passed keeps the answer for the same checks and push on resume.

A round that stops keeps its checkout, as any stopped run does, until the
plan is delivered again or lands.

A round that a plugin reload or a crash interrupted is carried on from its
record when the plan runs again. A gated answer goes through step 4, an
accepted one is gated first, and a round that had kept nothing is forgotten,
uncounted. Discarding a round, or carrying one on, removes from the plan
branch only the commits the host itself made in that round (the answer, a plan
record repair, a gate's approved fix, a plan gate correction); when the branch
holds any other commit after the commit the round keeps, such as one you made
there, the run stops with that commit and the commands that return the branch,
and nothing is changed.

**Faults are stops.** A remote that cannot be fetched from or pushed to, a
forge that refuses the token or does not answer, or a plan branch on the
remote that holds commits this run did not make stops the run; it never
fails it, so no automatic repair starts for a network, a permission or a
reviewer. The stop names the step, the remote or the forge, and what to do;
a remote's URL is never shown, only its name. The completion stays recorded
on the plan branch and no request is left half-made.

**Running the plan again repeats the delivery.** `/makina-implement <slug>`
after such a stop redoes no task and records completion no second time: the
final plan gates run again, and the same completion commit is pushed and its
request found or opened. A request already open from the plan branch is
reused and reported as updated; a recorded request that was closed is
replaced by a new one only after the run stopped on that close once and said
so: a delivery that is the first to find it closed pushes nothing, opens
nothing and stops. The same holds for a local landing interrupted after
completion was recorded: the next run lands the commit already made.

A stopped run whose request was merged meanwhile, for example after you
answered the feedback by hand, is not delivered a second time: running the
plan again finds the merge and lands the plan, as a look at a request in
review does. If that look cannot be taken and the delivery then finds the
recorded request merged, it pushes nothing and opens nothing: the run stops
again, keeps its delivery record, and the next start lands the plan. When the
plan branch holds commits made after the delivery, such as a correction of a
resumed run, that landing keeps the branch and reports how many commits on it
were not part of the merged request.

**If the request merged before a feedback push**, the round stops and names
the saved answer. Inspect that commit on the local plan branch. Run
`/makina-implement <slug>` to accept the merge as it stands. Makina verifies
the merge and checks that the plan branch still holds the answer. If either
check fails, the run stays stopped. Otherwise the plan lands directly, the
round counts, and the report says whether the request included the answer
commit. Makina keeps the local branch and checkout for you, pushes nothing
and posts no comment. You can apply any missing changes separately.
Neither the watch nor a bare `/makina-implement` takes this step.

**Check it now.** Both hosts ask before handling a request. Confirming can
land a merged request, stop a closed one, or run agents and checks, push
changes and post a comment.

**Competing starts.** If another session wins admission after auto mode
chooses a plan, auto mode ends and names the waiting plan and the reason.
That plan costs no attempt. Run `/makina-implement` again once it is free.
A continuous watch waits and tries again on a later pass.
This also applies to local delivery when another process holds a run,
admission or automatic repair lock on a published plan in this checkout,
or when the lock cannot be verified. The watch waits before checking requests
or taking tracker work. Auto mode names the blocker and leaves the next
plan unattempted.

**One plan in flight.** With request delivery a plan does not start or resume
while another plan of the repository is starting, running or in review. This
includes every worktree registered with Git. Each start checks live locks
again. For an unchanged checkpoint, makina can reuse the result of its
previous review check. When two plans start together,
the first to claim admission proceeds to preflight and the other is refused.
The refusal names the plan, its checkout if different, and its request if
open. If makina cannot verify another plan's run, admission or repair lock,
it names the plan and the cause, blocks the start and leaves the base
unchanged. Check the named lock and its owning session before retrying.
The next plan starts after an open request is merged. Auto mode ends
after a delivery with one notice naming the
request, starts nothing more while it is open, and `/makina-implement <slug>`
looks at the request once it is merged. Local delivery keeps none of these
limits.

A plan whose run stopped after its delivery, such as a feedback round that
could not be answered, is not in flight even while its request is open:
another plan may start. When feedback stops without a gated answer waiting
to be pushed, the watch still checks for a merge or closure. A merge can
advance your local base and land the plan. A closure stops further checks.
If the forge cannot be reached, the watch reports why and leaves the plan
stopped. Only a named start can resume the feedback round.

**Carried base commits are published.** When the run's base holds commits the
remote's base branch does not have yet (commits made locally and never
pushed), the plan branch carries them and the request publishes them for
review with the plan; the report counts them.

makina never pushes to the base branch (a plan branch named like it is a
stop before any network call), never force-pushes, never merges a request
and never deletes a remote branch. Git must already be able to push to and
fetch from the remote without a prompt (a credential helper, an SSH key):
the forge token (from `token_env`, the `gh` login or the keychain) authorizes the API calls only, and Git never
sees it.

## Continuous mode

`/makina-watch` turns on continuous mode for this repository: makina keeps
working until you stop it, and picks up plans and tracker items that appear
while it runs. There is one watch per repository, bound to the conversation
that started it, where it reports every step. It starts no model turn of the
main chat on either host.

Each pass reads the settings and the plans again, then does the first of these
that applies:

1. **Waits for a run already under way** that it did not start, such as a run
   a plugin load resumed or one you started yourself. When the watch sees a
   plan running or sees automatic repair of a failed run, even in another
   process, it counts that plan as tried. If
   the run stops or fails, the watch leaves it for you, even after a reload.
   It still waits for each new run you start for the same plan.
2. **Looks at every plan in review**, oldest plan first, as
   `/makina-implement <plan>` does: a merged request is landed, a closed one
   stops its run, changes a reviewer requested start a feedback round, and
   an open one changes nothing. When `source.title` excludes a plan, the watch
   checks only for a merge or closure. It skips the feedback listings on
   every such check, including for plans outside a named item's scope and
   rounds the watch has already tried without an answer. With
   `[delivery] kind = "pull_request"` it then waits while a request is still
   open, so one plan is in flight at a time.
   If a request in another Git worktree blocks the next start, the watch
   also checks that request for a merge or closure. It settles the result
   in the worktree that owns the run and leaves feedback to that worktree.
   Both checkouts must still point to the recorded delivery destination.
   The watch uses its own forge credentials. If it cannot verify the
   worktree or settings, it names the checkout where you can run
   `/makina-implement <plan>` to check the request.
3. **Implements the next plan** that is ready, resuming stopped, failed or
   interrupted runs first, exactly as a bare `/makina-implement` chooses them.
   Each plan is tried once per watch: a plan whose run stops or fails is left
   for you and is never retried in a loop. A run the watch started from a look
   at a request counts as that one try. So does a look that found the plan's
   request closed: the watch does not deliver that plan again. A stopped run
   whose record says its request was closed without a merge is not resumed: it
   is named once and left for `/makina-implement <plan>`, which looks at the
   request again. The watch reads the record once more when it starts a plan,
   so a close recorded after it chose the plan leaves the plan too. When the
   request was closed while the run was stopped, the watch's resume finds it:
   that start stops on the close, says so, and the plan is left from then on.
   With request delivery, a plan that cannot start because another plan's run
   is live is not tried: the watch waits and looks again. Losing the lock
   to a competing start, run or repair also leaves the plan eligible unless
   the watch sees a run under way on a later pass.
4. **Takes one step for the tracker**, when `[source]` names GitHub, GitLab, Azure DevOps or Jira:
   it records completion, continues an item in progress, or reads the
   next eligible item (see [How a tracker
   item is read](#how-a-tracker-item-is-read)). A GitHub issue is
   taken and closed together with its open sub-issues (see [Factory config](#factory-config)). Work on
   the item starts once a person approves it with `/makina-approve`, or with no
   approval when `approve = "automatic"`.

When a plan's eligibility depends on its title, auto mode and the watch
recheck the title in `STATUS.md` before starting work. A newly excluded
plan costs no attempt. The watch can still record a merge or closure
without starting feedback work.

Auto mode starts reading plans while its progress notice is in transit.
A delayed or failed notice does not block selection or cancel a start.
Auto mode reads the plan filter again before choosing each new plan and
checks it again at admission. Editing `source.title` leaves the current run
alone. Auto mode announces the new selection and skips newly excluded plans
without counting an attempt. If the settings become invalid, it ends with
the cause. Correct the settings and run `/makina-implement` again.

Auto mode and the watch start admission checks while the plan start notice
is in transit. A slow or failed notice leaves the plan eligible to run.
When a mode leaves plans for you because their requests closed without a
merge, it can report up to five at a time, with up to 500 characters per
reason. The notice counts any others. Open the dashboard for details.
The watch retries failed delivery on a later pass.

The watch checks for settings edits immediately before admitting a plan
or following a request. If they changed, it starts a fresh pass with the
new selection, without counting an attempt. It uses the settings it just
validated for admission.
If that read fails, the watch reports the settings problem and waits for its
poll interval. The plan remains eligible once the settings can be read again.

Auto mode lists unfinished plans that match its filter, including unreadable
records and their causes. It counts excluded unfinished plans separately.

An unreadable checkpoint or plan document keeps its plan out of auto mode
and the watch until the record can be read. If a plan file cannot be read
during admission, both modes name the problem and continue with other
eligible plans without spending that plan’s attempt. The watch can still
check the tracker and retries the plan after a poll wait. In auto mode,
run `/makina-implement` again when the file is readable. A readable but
invalid plan still spends its attempt. Shared checks still apply, including
Git’s ability to read the checkout. The dashboard names the problem and
withholds start, resume and retry actions. Stop remains available for a
live run or an unverified lock.

When no work can start, the watch names the oldest selected plan that needs
attention and explains what it is waiting for, including a missing dependency,
pending approval or a stopped run that needs a decision. If a start was
refused and the plan still has no run, the watch names the attempted plan
and shows `/makina-implement <plan>` to try again. It includes the cause
until a reload. The attempt survives the reload, so the watch still leaves
that plan for you.

A pass that finds nothing to do, or whose step fails, says why once and waits
`[watch] poll_seconds` (default 60, from 15 to 3600) before it looks again. A
tracker or forge that cannot be reached, settings that do not parse and plans
that cannot be read are such waits: they never end the watch, and nothing is
retried without the wait between. If delivery of a wait notice fails, the
watch tries it again on the next pass with the same reason. Once delivered,
the notice is shown once for that wait. Delivery time counts toward the
displayed next look. If the notice arrives after that time, the watch checks
again as soon as delivery finishes.

When a request lookup fails, the watch waits one poll interval before trying
that request again, even if other work keeps it busy. Each further failure
doubles the delay up to ten minutes or one poll interval, whichever is longer.
A successful lookup, a change to the delivery record or a new watch resets
the delay. A plan in review still holds its place in request delivery. While
a failed lookup holds that place, `/makina-watch status` and the dashboard's
Now view show the lookup's cause and when the watch will retry it. The watch
reports an unchanged failure to the conversation once.

When a tracker or forge requests a longer wait, the watch respects that
deadline and continues checking local work. The Now view and watch status
show the retry time. Requests to the same origin with the same credential
share the deadline across paths and watches. The host remembers up to 256
such combinations until the process exits.

- **Start:** `/makina-watch` answers one line that says where work comes
  from, how a finished plan is delivered and how often it looks. It is refused
  while the settings do not parse, while a watch of this repository already
  runs (the answer says whether in this conversation or another), and while
  auto mode runs, since both would start the same plans. It is not refused
  because nothing is ready: waiting for work is what it is for.
- **Stop:** `/makina-watch stop`, or `/makina-stop`. The watch ends at once,
  wherever it is: a wait is cut short, the reading of an item is interrupted
  and the item stays for the next watch, and a run the watch started is
  stopped even while the chat is receiving the start or repair notice,
  with `/makina-watch stop` recorded as the cause unless the run
  already has a stop request. If another run of the same plan starts while
  the watch is still reporting the first one, stopping the watch leaves the
  new run alone. Landed work is preserved. A stopped watch stays
  off. If its process dies after the stop request, opening the dashboard or
  checking status still leaves the watch off across plugin reloads.
  Stopping the watch or auto mode cancels pending progress notices, including
  the notice about waiting for another run. The mode still reports how it ended. With no watch running, `/makina-watch stop` turns off a watch that
  would have resumed at the next plugin load, or says that none is running.
  Stopping while startup locates the conversation cancels that resume too.
  If another watch replaced the saved record, startup leaves the replacement alone.
- **Inspect:** `/makina-watch status` says whether the watch is on, since
  when and in which conversation, what it last did and what it does or waits
  for now, the plans in review with their requests, and the items taken from
  the tracker. Each list shows five entries and counts the rest. A watch that
  runs in another process is reported as on, showing its recorded activity when
  read by a person (and omitting untrusted titles when read by a model). A watch whose lock cannot be verified is reported as one that may be running, with the cause.
- **After a restart:** a host plugin reload ends the watch but keeps its
  record, and the next load resumes it in the same conversation. Reload
  cancels outstanding request lookups without marking the plan stopped. It first
  waits for the runs that load resumes. Both auto mode and the watch wait
  for startup checks in this repository, including its linked worktrees.
  Checks in other repositories run independently. If a repository cannot be
  identified, both modes wait for the check to finish. The watch saves each counted attempt and the
  delivery state of each feedback round as it starts. After a restart it skips
  saved attempts and follows unanswered requests without repeating those
  rounds. A start interrupted before admission remains eligible. A crash
  before the save finishes can still lose that attempt. If saving fails,
  the watch waits for any run it started to settle, reports the failure and
  turns off. A new watch starts with no previous attempts. It still leaves
  plans where automatic repair stopped for you to restart by name.
- **Never on its own:** the watch never approves a plan unless
  `approve = "automatic"`, never merges a request, never retries a plan it
  already tried, never runs beside a second watch or auto mode, and never
  resumes after you stopped it.

Before contacting the tracker for a named item, Makina checks whether a
watch or auto mode already runs in this repository. A live mode or a lock
it cannot verify stops the command there. It checks again when registering
the watch in case another mode started during the lookup.

A watch started for one item follows every request in review. It only closes
its own item. For another item, the Now view shows which command to run
after that watch ends.

A run the provider rejects for good (for example an exhausted credit balance)
ends the watch, as it ends auto mode. This holds even when the chat cannot
receive the final report. A failure of the watch itself ends it
with the cause and turns it off.

`/makina-stop-plan <plan>` stops only that run: the watch goes on. If the plan
is in review, the watch looks at its request again on its next pass. A
feedback round the watch started, which you then stop this way, is not started again by the watch while it runs: it says
so once and only follows the request, until a round answers it or the
request is merged or closed. A round you started yourself is started again on the watch's next pass. `/makina-implement <plan>` runs the round.

### Changing trackers and upgrading intake records

Makina keeps a separate queue for each tracker location in a local repository.
It uses the service, API endpoint and repository or project (for Jira, the site
and deployment). The resolved remote counts when it supplies the location.
Switching trackers cannot transfer an issue's progress, comments or close
operation to a different issue with the same number. Changing a token or
filter keeps the queue.

In the Now view on both hosts, `take it`, `continue` and `read it again`
ask you to confirm the item and its tracker. If the tracker changes or
cannot be verified before the command runs, Makina starts nothing. Refresh
the dashboard and select the item again. A command you type uses the
current settings.

A `/makina-implement <item>` run keeps its original tracker across plugin
reloads. If the settings or remote point to another tracker, the run ends
before using it. Restore the original tracker and rerun the command to
continue. An older single-item watch record without a verified tracker
stays off. Verify the tracker and rerun the command to replace the record,
or use `/makina-watch stop` to remove it.

**On upgrade**, older intake files lack this identity. Makina pauses intake
for that service and names the file and the current tracker's digest. Stop the
watch and let active runs finish before reconciling those files.

1. Back up the old files outside the intake directory. Verify each item's
   original service, repository or project, and plan against trusted records.
   An issue number or a link in the record alone cannot establish ownership.
2. For a verified match, add the JSON field `"tracker"` with the exact digest
   shown for that destination. Move the file into a subdirectory named by
   that digest, keeping its filename and private permissions. Never overwrite
   an existing record.
3. Reconcile records for other destinations under their own settings. Leave
   uncertain records untouched until you can verify them. Restart the watch
   once all old records for that service have been reconciled.

`/makina-implement <item>` reads only the named item's intake record and
refuses to proceed if that record is damaged. It asks the tracker for that
key so an eligible item can be taken even beyond the queue's page limit.
The source filters still apply. For a GitHub sub-issue, makina also checks
whether its parent in this repository is selected. `/makina-watch` reads the
whole tracker queue and reports a damaged record anywhere in that queue.

### How a tracker item is read

With a tracker as the source, makina reads an item and never plans it. The item
is one plan, and each of its open sub-issues is one task of it, as written; an
item without open sub-issues is one plan with one task. Only GitHub lists
sub-issues, so on the other trackers an item is one task. No discovery, plan
author, packet author or planning review runs for an item, and no question is
asked of anyone.

1. **The item is read whole.** When an item is taken (not at every poll), the
   GitHub source reads the comments on the issue and on each open sub-issue,
   and GitHub's issue dependencies ("blocked by") among the open sub-issues.
   Only comments by the repository's own people are read: its owner, a member
   of the organization that owns it, or an invited collaborator; never a bot, a
   deleted account or a comment makina posted itself, which makina tells by its
   id and never by its text. The newest 30 comments of each issue are read, each
   cut to 4,000 characters. A blocker counts only when it is another open
   sub-issue of the same item in the same repository, and a server without the
   dependencies API is read as having none. Before claiming the item, makina
   checks every open sub-issue. If some listings succeed while others return
   404 or 410, it defers that item and retries with the same delay as an
   incomplete sub-issue listing. Only a consistent 404 or 410 across all
   listings allows the fallback for that item.
   If GitHub returns 404 or 410 for comments on the issue or an open
   sub-issue, the watch keeps the claim and gives the reading attempt
   back. It can take other work on the next pass, even when the retry
   is due. It retries the whole item after one minute, doubling the
   delay up to ten minutes, without posting a second claim.
   Comments are not part of what tells
   that an item changed. A GitLab, Jira or Azure DevOps item is read as listed,
   by its title and description.
2. **Two kinds of reader.** One read-only architect reads the whole item with
   the repository and answers the toolchains, the setup commands of a fresh
   checkout, one baseline check that passes on the repository as it stands and
   that every task must keep passing, the checks the finished work is judged
   by, and notes on what the item lacks. Then one read-only architect per task
   reads that task with the code it changes and answers the exact files it
   changes, its focused checks, which other sub-issues must land first,
   whether it needs a shell from the start (then an architect implements it,
   else a developer), and notes on what its text lacks. A reader has no shell
   and edits nothing, and it does not design, split, merge or re-scope the
   work. Each reader is told the commit and the base branch it reads. A
   reader's reply is one JSON object, refused when it does not fit, and gets
   one format correction, which can never turn a rejection into a reading; a
   reader whose reply is still refused is replaced once by a fresh reader.
   What a reader cannot know of your machine is checked as soon as it
   replies, and it is told: a toolchain that is no program on your login
   `PATH`, a check that runs a program installed under your home directory
   that the toolchains leave out, a file to change that is a directory. A
   reader that changed its checkout fails the reading.
3. **A sub-issue that cannot be worked is left out.** A task's reader rejects
   only a sub-issue that cannot or must not be done: one that says of itself,
   or of which the issue says, that it is superseded, withdrawn, obsolete or
   already done, or one that contradicts itself. A gap or an ambiguity is not
   a reason: the reader settles it from the issue's text and the code and
   says so in its notes. A rejected sub-issue is left out of the work: it
   gets a comment with the reason, it stays open, and the other readers go on.
   A sub-issue that waited for it is read again, knowing it is left out, and
   is then worked without it or left out too. A sub-issue whose reader, and
   the one fresh reader after it, gave no reply that can be used is left out
   the same way. The rest starts. If the issue's own reader rejects it,
   gives no usable reply or none of its sub-issues can be worked, the
   item is blocked. When all sub-issues are left out, each receives a
   comment explaining why.

   When several tasks need another reading, pending prerequisites go
   first so each dependent can see their outcomes together. Tasks in a
   cycle are reconsidered together. For N tasks, one reading of the item
   allows N initial task readings and up to 2N additional readings shared
   across the tasks. Each evaluation keeps its own correction and
   replacement limits. The Now view and log show how many rereads are
   used. If the next batch would exceed the limit, the item is blocked
   before that batch starts and no partial plan is published. Simplify
   the dependencies or split the item before retrying.
4. **The host writes the plan.** Code, not a model, writes the plan on the
   planning branch `plans/item-<key>`, the key in lower case with everything
   but letters and digits dropped (`335` gives `plans/item-335`, `ABC-12`
   gives `plans/item-abc12`): `PLAN.md`, `ARCHITECTURE.md`, `STATUS.md` and one
   task file per sub-issue that is worked. A sub-issue left out has no task,
   and `PLAN.md` names it with its reason. Each task is a `chore`, so the size
   bounds of a junior task (six files, 8,000 characters) do not apply to it,
   when the plan is written or when its run starts, and its file quotes the
   sub-issue's title, description and comments and the reader's notes as
   data, under a title and steps the host wrote. The plan passes the
   validation every plan passes and is ready by that alone: no model reviews
   it. A reading that does not end ready leaves no branch, checkout or record
   behind.
5. **The order of the tasks.** A task waits for the sub-issues GitHub says
   block it and for those its reader named, never for one left out. Beyond
   that, two tasks that change the same file (a lockfile aside) wait one for
   the other, so they never run at once. When two readers each name the
   other's task, the later one's is dropped. Sub-issues that GitHub itself
   says wait for each other in a cycle fail the reading, and the item is
   blocked.
6. **What is posted on the tracker.** When an item is taken, a comment that it
   is taken. After the reading, one comment on each sub-issue left out, with
   the reason; one comment on each worked sub-issue that says what its reader
   found (the files it changes, the checks that prove it, the sub-issues it
   waits for, that it needs a shell, the notes), left out when the reader
   found nothing; and one comment on the item (what it is made of, which
   sub-issues are left out, the baseline check, the checks the finished work
   is judged by, the notes on the whole item, the plan and branch, and what
   happens next). Each is posted once, and an item that is read again is not
   told a second time that it is taken or, for the same reason, that it could
   not be started. No comment names makina, a command or a file of it.
7. **Approval.** With `source.approve = "automatic"` the item's branch is
   approved in code and work starts with no approval. With `"manual"` it waits
   for `/makina-approve plans/item-<key>`. Use the exact branch shown in the
   notice to approve just that item. A bare `/makina-approve` approves every
   pending batch. While you decide, the watch still
   notices approvals and resumes interrupted readings for items it already
   took. It waits before taking a new item. If automatic approval fails, watch
   keeps the item ready, continues with other work and retries after one minute,
   doubling the delay up to ten minutes. Status and the dashboard show the
   cause and retry time. Naming the item explicitly skips the delay.
   On approval the plan lands under
   `docs/plans/` with its number, as `NNNN-item-<key>`. A run that starts
   immediately after manual approval can post progress and link its request
   to the item before the watch next checks the tracker.
8. **When the plan is complete.** For Jira and Azure Boards, omitting
   `source.done` leaves the tracker state unchanged. Makina still posts the
   completion comment once, records the item as `completed`, and skips it on
   later runs. Older Jira and Azure records may show `done` without evidence
   of a transition, so the item command reports only that work is complete.

   On GitHub the sub-issues that were worked are closed,
   then the issue. A sub-issue that was left out stays open, and the comment
   on the issue names it: close it if it is not wanted, or rewrite it. Once
   its issue is closed, a sub-issue the source selects is an item of its own.

   If the tracker refuses a close, the item stays approved. The watch gives
   other work a turn and retries the close on a later pass. The first retry
   waits at least one minute. Each further refusal doubles the delay up to
   ten minutes. If the tracker asks for a longer wait, the watch saves that
   later retry time. After each successful sub-issue close, makina saves its progress.
   A retry resumes at the first close without a saved acknowledgement. Both
   progress and the delay survive a restart. The watch status and dashboard
   show the failure. When a tracker cooldown prevents makina from sending
   the completion comment, the comment stays pending for the next retry.
   If the tracker refused that comment or delivery is unconfirmed, the
   warning remains in status, the dashboard and the item command after
   closure. Check the tracker before posting a missing comment yourself.
   Older records do not distinguish attempts from acknowledged delivery.
   When no mode is running, `/makina-implement <item>` retries that item
   without waiting for its delay to expire.
9. **A blocked item.** The watch reads a blocked item again once its title, its
   description or one of its sub-issues changes. It checks the full description,
   including text omitted from the reader's excerpt. After an upgrade, a blocked
   item with a description longer than 20,000 characters on it or an open
   sub-issue may be read again once because older records covered only the
   excerpt. Naming it with
   `/makina-implement <item>` has it read again as it is, unchanged or not, so
   a reader's question answered in a comment needs only the command again. A
   stop during reader cleanup leaves an unfinished reading in planning,
   even if the reader just declined the item or reported a failure. A
   reading interrupted twice for one version of the item blocks it.

   A cycle between open GitHub sub-issues blocks the item before a claim.
   Watch checks those dependencies again after one minute, doubling the delay
   up to ten minutes while the cycle remains. This schedule survives a restart.
   It does not fetch comments or start readers for these checks. If GitHub
   stops supplying dependency data, the item waits for a complete answer.
   Removing a blocking link is enough to resume. For a block recorded before
   this feature, name the item once to start these checks.
10. **Plans an earlier version authored.** An item whose branch holds plans an
   earlier version authored and a person has not approved is read again; that
   branch is never approved in code and is left as it is, for you to approve
   with `/makina-approve <branch>` or to remove. Authored plans you already
   approved stay the item's plans.

### Progress on the tracker item

A plan that intake read from a tracker item reports its progress on that
item, as comments, whichever tracker it is: a Jira ticket, a GitHub issue, a
GitLab issue or an Azure Boards work item. It does so for every run of the plan, started by the watch or by
`/makina-implement`.

- **A task that landed.** Once a task has passed its gates and its independent
  review and has landed on the plan branch, the item is told: the plan, how
  many of its tasks are done, the task's title, and the implementer's own note
  on what the task now provides.
- **A delivered plan.** With request delivery, the item is told the pull or
  merge request's link once it is opened.

These join the comments intake already posts: that the item is taken, what each
open sub-issue needs and what the item is made of once it is read, that work on
it starts, why it is blocked, and that its plan is complete.

No comment is worded with makina's name, one of its commands or one of its
files: the people who follow an item follow the work. The same holds for a
feedback round's comments on a request and for a request's title and
description. What you run next is said in the conversation instead. A comment
is the text you read and nothing more: makina adds no marker, signature or
credit to it, shown or hidden. One thing is not makina's wording: a cause
quoted from a failure is posted as the failure states it.

The implementer's note is the agent's own. Every implementation report may
carry an `update`: one to three plain sentences for the people who asked for
the work. The agent is not told who reads it or where: it does not know
whether the work came from Jira, GitHub, GitLab or Azure Boards, or from no tracker at all,
and it holds no token. The host keeps the latest update of a task and posts it
only when the task is accepted, so the item never shows a claim that a gate or
a review then refused. A report without an update is posted without a note.

- The note is bounded to 600 characters and made one line. Local paths and URL
  credentials are removed, no `@name` or `[~name]` in it notifies anyone, and
  no `#12`, `!12` or `GH-12` in it links an issue or a request. The task's
  title is posted in the same form, so a route such as `/api/v1/widgets` in a
  title reads `<local path>` there.
- Task comments are sent in landing order while workers continue. When 32
  comments are pending, including the one being posted, makina logs and
  skips new task comments until there is room. Once workers finish, makina
  gives the queue two seconds before ending any wait to find or connect to
  the tracker and cancelling unfinished posts. A stop does this immediately.
  A failed post is logged and the task stays landed.
- An item is told at most once of a task. An interruption between the landing
  and the comment loses that comment and never repeats it.
- A plan that came from no tracker item (`kind = "plans"`, or a plan you
  wrote with `/makina-plan`) tells nobody; its updates stay in the run's
  record.

### Starting the watch by talking

You can tell the main chat what to watch instead of editing the settings file:
"watch the Jira project ABC, label makina, only what is not done, and ask me
before each plan is approved". The model calls the `watch` tool
(`makina_watch` on OpenCode, `mcp__plugin_makina_makina__watch` on Claude
Code), which does the rest in code:

1. **It writes only `[source]`.** The table is replaced whole with what you
   described: for Jira a `jql` query and optionally the `started` and `done`
   transitions; for GitHub, GitLab or Azure DevOps the `labels`, `assignee`,
   `milestone` and `title` (and, on Azure, the Boards states `started` and
   `done`); or `plans` for the plan records. Every other line of the file is
   kept as written. A source the settings would refuse is refused with the
   same message and nothing is saved.
2. **It proves the source first.** The tracker is asked for the items the
   source selects before anything is saved. A query Jira does not accept, a
   token the tracker refuses and a variable that is not set are refusals that
   save nothing and start nothing. The answer names the items by key (the
   first 25, the rest counted) and never returns an item's title or text to
   the model.
3. **It starts the watch**, exactly as `/makina-watch` does, in the
   conversation that asked. When the watch already runs, the saved source
   applies from its next pass, since every pass reads the settings again.
   While `/makina-implement <item>` runs for the repository, a start is
   refused, nothing is saved, and the answer names that run. A watch whose lock
   cannot be verified is refused the same way, with its cause.

The tool also takes `check` (prove a source and list what it selects, saving
and starting nothing), `stop` and `status`. The status it returns is the one
`/makina-watch status` prints, with each tracker item named by its key alone:
an item's title is text other people wrote, and no answer of this tool hands
such text to the model.

Three things stay yours, once per repository:

- **The service table.** The tool never writes `[jira]`, `[github]`,
  `[gitlab]`, `[azure]` or `[delivery]`: they say where a token is sent and how work
  leaves the machine. When the table for the source is missing, the refusal
  shows the lines to add.
- **The token.** It lives in the environment variable the table names, in the
  environment the host was started from, in the system keychain when the table
  says `token_source = "keychain"`, or for GitHub in the login of the `gh`
  command line when it says `token_source = "gh"`.
- **Approval.** `approve` has no default: say whether each read item waits for
  your `/makina-approve` or starts with no approval. The model is told to ask when you
  did not say.

Only the main chat may call the tool. Every role (developer, reviewer,
architect, planning and repair roles) is denied it.

For Jira, with request delivery to GitHub, the whole set-up is:

```toml
[jira]
site = "https://your-site.atlassian.net"
email_env = "JIRA_EMAIL"
token_env = "JIRA_TOKEN"

[github]
token_env = "GITHUB_TOKEN"

[delivery]
kind = "pull_request"
```

Then: "watch project ABC with the label makina, manual approval". The tool
writes:

```toml
[source]
kind = "jira"
approve = "manual"
jql = "project = ABC AND labels = makina AND statusCategory != Done"
```

Every issue the query returns is taken once, so the query should leave out
what is done. With `started` and `done` set, makina also moves the issue
through those transitions. It attempts `started` once after saving the ready
plan, before approval. A refused or interrupted reading therefore leaves the
ticket in its original status. Retries still require the ticket to match the
JQL. If an earlier version moved it out of the query, restore its eligibility
before asking for it again.

For a Jira Data Center, a GitHub Enterprise Server or a GitLab you host, the
tables differ only in what
[Services you host yourself](#services-you-host-yourself) shows, and the
refusal for a missing table shows those lines too.

## The journal

Makina keeps a full local record of what it does, so that after a failure you can
hand one folder over for analysis. Nothing is sent anywhere. Each load of the
plugin (an OpenCode location, or a Claude Code engine server) writes a folder of
its own:

```
$XDG_STATE_HOME/makina/journal/<repository>-<hash>/<time>-<pid>-<id>/
```

(`~/.local/state/makina/journal/` by default). Entries no single loaded instance
can claim (a process with several plugin loads, or a host loaded for no
directory) go to `journal/shared/<time>-<pid>-<id>/` in the same layout. A reload opens a new folder, so a
run resumed after one continues there. A report of a run that failed, or whose
automatic repair stopped, ends with the folder it belongs to. A command that
fails unexpectedly says so with the error's own message (secrets removed, cut at
400 characters), and on Claude Code ends with the folder too; the same line is
also appended to `~/.local/state/makina/diagnostics.log`.

`events.NNNN.jsonl` holds one JSON line per event, in order:

- the process, system and Bun version, where the plugin was loaded from, the
  checkout, its Git version and its `factory.toml`;
- each tool call, command and started workflow with what came back, and each
  failure with its stack trace and causes;
- task stages, each report about an agent at work in a task (a role session or
  a gate: queued, running, then how it ended), notices, checkpoints and
  role starts and ends. Each phase starts with a full `checkpoint` event.
  Between snapshots, `checkpoint.delta` contains the current run fields in
  `run` and only new or changed entries in `tasks`. Replace those task entries
  to reconstruct the next snapshot. After at most 64 changes the journal
  writes another full snapshot. The separate checkpoint used to resume a
  run stays complete on every save;
- elapsed milliseconds and stage for checkout scans (`checkout.snapshot`),
  elapsed milliseconds for declared input
  reads (`proof.inputs`) and gate sweeps (`gate.sweep`), including how many
  checks reused a proof. A `proof.bypass` entry names the gate and explains
  why it ran fresh. Each `gate.command` separates time waiting for a slot
  (`waitMs`) from command time (`ms`);
- each prompt sent to a role and the messages read back;
- each Git command with its directory, input, exit status and output (about
  64 thousand characters of each at most), and each shell command the host runs,
  such as a gate, with its exit status, its output and the names of the
  variables set for it, never their values. The one command that reads your
  login shell's `PATH` prints that shell's whole environment, so it is recorded
  with its exit status and the number of variables it read, never its output;
- each request to GitHub, GitLab, Azure DevOps or Jira with its method, URL, body and reply,
  never its headers.

`sessions/` holds what each host keeps of a role session, its tool calls among
it: on OpenCode the session's own messages; on Claude Code a copy of the role
agent's transcript, taken at the end of each turn (its last 64 MiB), or, with
roles run as processes, every line sent to and read from each process. Your own
conversation with the main chat is not copied; what it asks of Makina is.

Secrets are removed as each entry is written: the values of the variables your
settings name for a service's token or account, and of variables whose name
contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `API_KEY`,
`APIKEY`, `ACCESS_KEY` or `PRIVATE_KEY` (values of 8 characters or more); GitHub,
GitLab, Atlassian, Slack, AWS and `sk-` keys, JSON web tokens and private keys;
`Bearer` and `Basic` credentials; and the user and password in a URL. This cannot
recognise every secret. **A journal holds your code, prompts, command output and
local paths, so look through it before you send it.**

To hand one over, zip its folder, for example:

```sh
cd ~/.local/state/makina/journal/<repository>-<hash>
zip -r ~/makina-journal.zip <time>-<pid>-<id>
```

If no report named the folder, take the newest one. A file holds 32 MiB, after
which the next starts; a stream keeps its first file and its seven newest, and a
single value over about a million characters keeps its start and end.

A repository's journals may take 2048 MB together, which `factory.toml` changes:

```toml
[journal]
max_megabytes = 8192
```

Past it, the longest untouched are removed when the plugin loads for that
repository, never one written within the last day. Nothing else removes a
journal. A checkout without settings of its own, such as a linked worktree, goes
by its main checkout's, and settings that cannot be read remove nothing. A
journal that cannot be written never stops the work; the next entry written
counts what was lost. At each load makina also removes Git output files a killed
host left in `git-output` under its cache directory, when they are older than a
day.

## Model

On Claude Code a role's model is written `<model>#<effort>` in `[models]` and in
`/makina-model`. `<model>` is an alias (`opus`, `sonnet`, `haiku` or `fable`) or a
full id beginning `claude-`, optionally with the `[1m]` one-million-token context
suffix; `<effort>` is `low`, `medium`, `high`, `xhigh` or `max`, for example
`opus#xhigh`. An unset role, or `inherit`, pins the main chat's model and effort
as the host reports them when the role starts, so it never falls back to a
catalog default. Each Makina command run tells the engine the main chat's model
first, so a start command works before your first message: its effort is the
latest turn's, else the `effortLevel` of that model's own `modelSettings` entry in
Claude Code's settings, else the top-level `effortLevel`; with none of them, a
start whose roles inherit the main chat's model is refused until a turn has run. OpenCode keeps its own `provider/model#variant` grammar.

The invoking session's model is the pipeline's default: on OpenCode `/makina-plan` authors
in that conversation, while on OpenCode `/makina-implement` admits a visible coordination
prompt and the main model invokes `makina_implement`, after which the host drives
each task's stages through developer, reviewer, or architect children;
`[models]` overrides only the corresponding role's model, never whether it delegates. On Claude Code the implementation starts directly, with no model turn, as the command table says.
Admission reports the resolved developer/reviewer/architect models
and warns when developer and reviewer share one model; configure a stronger
`[models].reviewer` for a large plan rather than assuming the inherited model
will independently catch the same blind spots. Task developers and reviewers
receive the approved plan, architecture and frozen-record paths; a focused
task proof never excuses contradicting an API contract, bound or documented
behavior, and reviewers are told to reject such contradictions even when the
task gate passes.
If a task stops during review or before landing, the host checks the current
task gates on resume. A failure blocks landing. The reviewer gets the passing
evidence, including any proofs the host can still reuse.

Each review round gets a fresh read-only session — never the author judging
their own work. A change larger than one reviewer judges at once is split into
bounded scopes of changed lines, each judged by its own fresh read-only
reviewer. One more reviewer judges defects that span scopes and changes
outside line ranges, including file modes, renames, binary content and empty
files. A round
never has more than 24 such scopes, so a change past that (a large generated
record, for example) is split evenly into 24 larger ones, every line still
judged. The fixer receives every defect class at once, with each report's
location, note and suggested fix. If the combined checklist exceeds 1 MiB,
the host keeps the verdicts and fails the task without sending a partial
checklist. The scopes of a round are judged at the same
time, by at most eight reviewers at once across every run in the process, so a
round takes about as long as its slowest scopes rather than their sum. A scope that does not deliver its verdict
leaves its range unreviewed, and the round establishes no coverage, so the
task is never accepted on a partial review. After an interruption, the host
reuses delivered verdicts only when the reviewed tree, approved revision,
reviewer instructions, task checks and evidence, ledger and scope assignments
still match. A change to any of them starts a fresh round.
A scope that delivers no verdict
is judged again by a fresh reviewer, and a round that still leaves a range
unreviewed is reviewed again on the same snapshot; a delivery failure is not a
defect, so only an exhausted delivery reaches an architect. A round accepts a
task only when every scope's reviewer said ACCEPT: a rejection that names no
finding sends the defect classes still open back to the fixer, and one that
leaves nothing to fix is no usable verdict, so fresh reviewers judge its scopes
again on the same snapshot and the task is never accepted on it. When nothing is
left because the host itself dropped a later round's findings as about code the
task did not change, the review says so, and the architect asked after the fresh
rounds is given those findings by title and file. A reply that says ACCEPT
beside another verdict it states as a key and a value, in any spelling, is no
verdict and is asked for a format correction. A reviewer asked to correct its
reply's format may only restate its decision, so a corrected ACCEPT stands only
after a first reply that itself said ACCEPT and named no other verdict and no
finding; after any other first reply it is no verdict. The host checks the checkout before and
after each reviewer turn. Reviewers already waiting when a check starts share
that result. A later request always gets a fresh check. The host reads each
file cited by line once per round to check those lines against the reviewed
commit, reading at most four files at once.
A reviewer that changes its read-only checkout fails the task, and the host
first returns the checkout to
the reviewed snapshot, so nothing the reviewer wrote is committed with the
failure; no scope verdict of that round is kept, so the next round judges every
scope again. When the host cannot return the checkout, it leaves it as it found
it, commits nothing in it, and refuses every later claim of the task (a retry in
the live run, the next run, a repair's recovery) with the checkout's path and the
commands that return it to the reviewed commit; a checkout that is clean at that
commit is used again. A reviewer whose session cannot be confirmed stopped leaves
the same mark on the task's checkout, and the host commits nothing there. The dashboard records
task stages immediately. The main chat receives notices in order while workers continue. When delivery falls behind, each task keeps its latest waiting progress
notice. Completion and failure reports take precedence. Once eight outcomes are pending, a
worker posting another waits for room. At the end of the run, the factory allows two seconds
for outstanding reports and names a delivery warning if chat is still stalled. Full role
results stay in the role's own conversation, and completed sessions retain inspectable transcripts.
A long role turn resends its whole conversation with every model step, so on
OpenCode a factory role's request is bounded: once it exceeds about 120k tokens
of messages, its oldest tool outputs (beyond the eight most recent) and the text
of its oldest plain-text reasoning (beyond the four most recent parts) are
replaced with a short note until it is back to about 60k, and the same parts stay
cleared for the rest of the turn so the provider's cached prefix stays stable.
Providers replay every earlier step's reasoning, so without this a long turn's
old thoughts, not its tool outputs, dominate the request. The role can rerun a
tool to see a cleared output again; prompts, reply text, tool calls, signed or
encrypted reasoning and the stored transcript are never changed.
Sessions the Makina dashboard creates (run sessions and the
Makina tab) are pinned to the TUI's selected model, and the dashboard
refuses to create a run session when no model is selected, because a
model-less session is resolved by the host to an arbitrary catalog default
(the newest model in the inventory, which changes as new models are released
and may not even be callable).

## Semantics carried over from Makina

- **Host-owned lifecycle**: task status, landing OIDs, and the roll-up are
  written by the factory, never by the conversation.
- **Plan-level gating**: under the run lock, before any model spend or witness
  preflight, `/makina-implement` refuses a plan whose `PLAN.md` `depends_on`
  plans are not completed in both their own `STATUS.md` and the
  `docs/plans/STATUS.md` roll-up row; disagreement
  between the two records blocks admission. The plan's own status file can
  hold up to 1 MiB and the shared board up to 8 MiB. Validation and admission
  reject an oversized `STATUS.md`. The dashboard shows the size limit and
  automatic scheduling skips the plan until the file fits. A symbolic link, FIFO or
  oversized record is unreadable and completes nothing. If a completion
  update would exceed the limit, makina leaves that file unchanged and
  reports the proposed size. Shorten descriptive text while preserving
  completion history, then retry.
- **Isolation**: each task gets a worktree under `.makina/factory/`
  (gitignored, ensured at preflight); every packet forbids git write commands
  — the host owns the branches and does the committing; task reviews run as fresh
  read-only role subagents that judge but never build. No Git hook of the
  repository runs on a Git command the host runs itself (its commits, merges
  and checkouts), so a hook can neither change a tree the host verified nor
  refuse one of its commits; your own Git commands run your hooks as before.
  This includes hooks defined in Git configuration (`hook.<name>.command` with
  `hook.<name>.event`): before it starts a Git process the host lists the
  configured hook names and starts the process with `hook.<name>.enabled=false`
  for each. The listing is remembered for two seconds per directory, so a hook
  configured less than two seconds before a host command may run once; a Git
  call whose hooks cannot be listed is not run and fails with `its configured
  hooks could not be listed, so it was not run: <Git's own error>`. The host's
  own Git commands also run without `core.fsmonitor`, do not follow
  `submodule.recurse` or `diff.submodule`, read a closed standard input, and
  never run inside a submodule or other repository checked out in a checkout:
  uncommitted content inside one is not reported by a status, and the host
  commits a checkout that holds one with the commit that repository is at, as
  Git does. When a host Git command exits, even on failure, makina terminates
  any helpers still in that command's process group. A helper that starts a
  separate session is outside that group.
  In a checkout makina made for a role it judges nothing by a mark in
  the index: an index there that marks a path `assume-unchanged`, or
  `skip-worktree` outside a sparse checkout, stops the work with `refused: the
  index of <checkout> marks <paths> as unchanged whatever the working tree
  holds (assume-unchanged or skip-worktree), so Git reports and stages no change
  there; makina judges no checkout whose index hides a path: clear each mark,
  with "git update-index --no-assume-unchanged -- <path>" or "git update-index
  --no-skip-worktree -- <path>", and run again`. In a sparse role checkout a
  skip-worktree mark on a path the sparse patterns include is refused too (`...
  marks <paths> skip-worktree though the sparse checkout's own patterns include
  them, so Git reports no deletion there; ...`): run `git sparse-checkout
  reapply` there. On Git older than 2.41 this case is not detected. Your own
  marks in your own working tree are left as Git reads them.
- **Plan-record integrity**: during a run no role subagent may edit the plan
  record — `PLAN.md`, `ARCHITECTURE.md`, `STATUS.md`, or a task packet (the
  edit denials and raw-shell denial); the host
  also restores the plan directory to its committed state
  before every commit that follows an agent turn; on start/resume and at
  integration verification boundaries it automatically repairs drift from the
  approved revision, retaining host-written progress, landing OIDs, and run
  notes without touching implementation files or other plans. Repairs are
  committed on the plan branch, and changes during verification require a fresh
  pass within the existing repair budget — a half-done task cannot
  quietly delete unfinished requirements, and repair failure preserves the
  branch. This non-interactive repair does not prematurely mark the plan complete
  or invoke the model-led `/makina-repair` workflow.
- **Gates and review**: the host runs every gate the task is accepted against and returns
  failures to the live implementation session for in-place correction; a fresh reviewer each
  round verifies the Done when against host evidence and answers a verdict object the host
  reads directly from the reviewer child;
  malformed verdict JSON gets one free retry, and a finding titled by `summary` or
  explained by `detail` or `evidence` is read as its `title` and `note`; failures return the developer's
  diagnosis and host evidence to the next fresh developer.
  Exhausting the shared developer retry budget transfers implementation to the
  architect, followed by gates and fresh independent acceptance; reviewers never edit.
  Before each merge into the plan branch, the host checks that the task's
  checkout is clean and its branch and HEAD still match the exact commit
  review accepted. A change blocks the landing. Only a fresh acceptance
  after a conflict replay replaces that commit.
  Acceptance requires an empty findings list; every unresolved finding, even
  minor, means rejection. If a reviewer labels findings `ACCEPT`, the host
  treats the reply as `REJECT` and preserves those findings for the fix pass.
  A round that leaves only minor findings is fixed like any other, but its
  correction spends none of the task's retry budget, at most twice per attempt
  of the task, so a task is not failed, and its run sent to a repair, over a
  remark the reviewers ranked below a defect.
- **Conflict replay**: a landing that conflicts with the plan branch is
  replayed into the task worktree and sent back to the implementer; each
  landing attempt, including every conflict replay, spends one of the task's 9
  persisted merge attempts (the budget survives resumes and is re-armed only
  when a failed task is explicitly retried), and an exhausted budget fails the
  task closed; conflict edits require gates and fresh independent acceptance
  before another landing attempt. A merge Git refuses before it starts, as when
  another process holds the plan checkout's index lock for a moment, is tried
  again up to 3 times after a short wait and spends no merge attempt; a merge
  that is still refused fails the task with Git's own message. A landing
  attempt that a stop ended, or whose conflict worker's session was lost, spends
  no merge attempt. A stop while a landing is queued or waiting to retry
  prevents the merge. If Git has already started the merge and it succeeds,
  the host records the landing before stopping.
- **Final plan gates**: after the last task lands, the plan-tier gates (the configured
  gates without `scope = "task"` and the plan's own `checks`) run once on the combined
  plan tree. A task's own checks and the task-scoped gates are not run again: each task
  passed them in its own sweep before it landed. A plan that declares no plan-tier gate
  lands without a sweep when allowed. Completion and delivery reports label it
  as task-only verification. A failed gate does not end the sweep (only a gate that changed
  the checkout does), so the failure names every failing gate and quotes the bounded
  output of the first three, which the automatic repair receives with the blocker. A
  failed gate that declares a `fix` is corrected by the host first and the sweep runs
  again on the committed result (see [Gate fixes](#gate-fixes)). One command runs once
  in the sweep: a plan-tier gate that repeats another check's command, inputs, setup,
  fix and deadline runs with the first one, and the log names each repeat. A refused
  fix fails its gate without a retry, even if the checkout stayed unchanged.
  When a gate's own command still fails, the host runs it a second time on the
  unchanged tree. A repeated failure stands. A gate that passes the second time
  counts as passed and is named as not deterministic in the log and the final
  report, so a noisy timing proof does not send the plan into a repair. A gate whose
  failed run took longer than `caps.gate_confirm_seconds` is not run again; its first
  failure stands. If setup fails or a command never starts, times out or is
  terminated, the host skips both confirmation and architect correction for
  that gate. If this happens during confirmation, the gate stays failed and
  the report shows both attempts with an inconclusive result. A checkout or
  input violation ends confirmation for the entire sweep.
  A standing failure of a gate's own command is corrected in the run
  by an architect whose correction a fresh reviewer must accept, and the sweep runs
  again on the corrected tree. A
  failure no correction cleared fails the plan closed: nothing is merged to the base branch, every task
  stays landed, and resuming reruns only the final gates.
- **Landing**: completion is stamped in both records a dependent plan's start is
  judged on — the plan's own `STATUS.md` (`status: completed`, with its heading and
  its Status, Progress and Integration lines rewritten to match) and its
  `docs/plans/STATUS.md` roll-up row (appended when the board has none) — then
  `squash`/`merge` onto the base branch; the integration worktree and plan
  branch are purged.
- **Delivery**: with `[delivery] kind = "pull_request"`, the accepted head is pushed as the plan branch and opened as a request in place of the landing above; the base branch is not touched.
- **Lock**: a run lock under `.makina/factory/<slug>/` refuses concurrent
  runs. A lock whose recorded owner process no longer exists is reclaimed
  immediately, and a live owner's lock (including another user's process)
  never expires, however long the run takes. A lock with no readable owner
  counts as live for 30 minutes; after that the run is refused with an
  instruction to remove the lock by hand if no run is active. While a lock is
  judged and taken or removed, its process holds a guard directory for about a
  millisecond, and another process waits about a second for it: `lock.guard`
  beside the run lock, `<lock>.guard` beside a start's admission lock and the
  automatic repair's lock, and, for the watch's lock and the locks of auto mode
  and of a plan approval, `<repository folder>.<lock>.guard` beside the
  repository's folder under `$XDG_STATE_HOME/makina/watch/`, `auto/` or
  `approval/`. A guard whose process no longer exists is taken over at
  once, and one left empty after five seconds. A guard that stays held refuses
  the start, the repair or the look with a refusal that names the guard and its
  holder (`... <guard> stayed held by <holder>; remove it if no makina process
  is at work on it`, the holder being `process <pid>` or `a process that cannot
  be told`), and a lock that names no
  owner under its guard is reported as `the lock <path> holds no owner; remove
  it if no makina process is at work on it`. A watch whose lock cannot be
  verified for either cause is never called running: the kill switch lists it as
  `the watch (lock unverified: ...)`, and `/makina-watch`, `/makina-watch
  status`, the `watch` tool, a bare `/makina-implement` and `/makina-implement
  <item>` each answer `a watch may be running for this repository, and its lock
  cannot be verified: ...`; no watch is started or resumed over it, the `watch`
  tool saves no source, and an automatic repair whose lock's guard stays held
  stops with the guard's text instead of yielding.

## Development

```sh
bun install
bun run test    # tests + mock-model runs; requires 80% aggregate line/function coverage
bun run check   # Biome formatting and lint checks
bun run lint    # Biome lint checks only
bun run format  # Apply Biome formatting
bunx --no-install tsc --noEmit
bunx --no-install tsc --noEmit -p tsconfig.core.json
```

The coverage suite runs up to ten test files concurrently by default.
Each worker can start several Git and host processes. Set
`MAKINA_TEST_PARALLEL` to a positive integer to tune the worker count,
up to the available CPU parallelism.

The checkout is a Bun workspace (`packages/core`, `packages/opencode`,
`packages/claude`, `packages/claude-guard` and `packages/cli`, all private); every command runs
from the repository root. `bunfig.toml` pins `[install] linker = "hoisted"`, so
`bun install` puts one `node_modules` at the root with each workspace package
linked under its name. A focused proof is
`bun test packages/core/test/plan.test.ts` (any test file), run from the root:
the root `bunfig.toml` preloads the isolation fence
`packages/core/test/stateIsolation.ts`, so a test started from inside a package
directory is not fenced and fails closed.

`bunfig.toml` also preloads `@opentui/solid/preload`, so Bun compiles the TUI's
JSX (`.tsx`) with `babel-preset-solid` and runs `solid-js` against the
reactive runtime instead of its server stub; the dashboard is tested
headlessly with OpenTUI's test renderer (`packages/opencode/test/tuiDashboard.render.test.tsx`).

`.github/workflows/ci.yml` runs the same checks on Ubuntu and macOS for every
push to `main` and every pull request, when a person starts it by hand, and
before a release is published. The suite has also been run in
containers of Debian 12 (Git 2.39), Debian 13 and Ubuntu 24.04. Tests that need a view only the Linux kernel
gives are skipped on macOS.

`bun scripts/live-github.ts <clone> <account>` checks the GitHub work source
and the pull request delivery against a real repository: it opens issues, a
label, a branch and a pull request there, comments, merges the request and
follows the merge. It is not part of `bun run test`. Point it only at a
repository made for it, and delete that repository afterwards; the token is
read from `MAKINA_LIVE_GITHUB_TOKEN` and never printed.

### Releasing

`.github/workflows/release.yml` publishes a GitHub release once the checks pass:

- every push to `develop` becomes a pre-release of its own, tagged
  `v<version>-dev.<run number>`;
- a pushed tag `v<version>` becomes the release of that version, and is refused
  unless `packages/cli/package.json` declares the same version.

To release a version, set it in `packages/cli/package.json`, commit, then tag
that commit and push the tag. Set the next version afterwards, so that later
pre-releases are numbered past the one released. Old pre-releases stay until you
delete them.

Before publishing, the release runner installs Claude Code 2.1.345 in a
temporary directory so `install all` validates both Claude plugins against
the same version on every run. The import check uses the installed
snapshot’s `bunfig.toml` to load the Solid JSX runtime for the OpenCode TUI.

A release carries `install.sh`, `makina.tar.gz`, its SHA-256 and nothing else.
`bun run release-assets <dir> develop <number>` (or `tag <tag>`) builds the same
files into a new directory outside the checkout, and `bun run pack-release <dir>`
only the unpacked package. Both build the committed `HEAD`, refuse uncommitted or
untracked served files and a missing `bun.lock`, ship no tests, and publish
nothing.

## Not implemented (yet)

- `task_grain` enforcement (an authoring-time concern of the full Makina host).
- Token-level role streaming in the main chat: activity and bounded developer
  summaries appear there, while full transcripts remain in the retained child
  sessions; the dashboard and footer currently require local filesystem access.
- Claude Code platform limits, accepted for the second host: the dashboard pane,
  progress band, settings panel and dialogs exist only in an interactive session, since mods do
  not draw under `claude -p` or the SDK; no external process can interrupt an
  interactive session, so `/makina-stop` works only inside the session that owns
  the run; the mod API exposes no session id, so the engine server reads
  `CLAUDE_CODE_SESSION_ID` once, when it starts, and the main model can read the
  engine server's credential file; the mod API cannot hide a tool, so `host_hello`,
  which says where the engine server listens, is advertised to the main model and
  denied to it by the mod; a role agent runs inside this session, so your other plugins stay loaded
  and their hooks run on a role's tool calls, where one that answers a permission
  check with a broad allow would override a role's hook; a provider connection that
  stays silent holds a role until a person stops the run; and a role's failed
  turn is told a provider's answer from a lost connection by a field of Claude
  Code's agent transcript that no contract promises, so anything it cannot prove
  fails the role's turn rather than restarting it. Each limit is recorded in
  `docs/claude-code-port.md` (Known gaps).

No role turn (development, reviews, architect consultations and takeover, conflict
resolution, and the final plan gates) has a time bound; a deadlocked process of the
role's is killed instead, as the factory steps above describe. Host-run gates are
bounded: each defaults to a one-hour deadline that a gate's `timeout_ms`
overrides; Git commands have no fixed execution cutoff.
Wait requests renew in bounded 30-second slices without interrupting the worker
or resubmitting work. Activity checks use the same request deadline and honor
stops. If a check times out, the host uses the transcript to judge progress.
After 15 minutes without activity, an unchanged transcript can cause the host
to interrupt and recover the role. OpenCode tool output and state changes count
as activity. A steady busy indicator alone does not.
For a role using `makina_verify`, the inactivity check protects a queued wait
for one hour or the command's timeout, whichever is longer. It also follows
the actual deadlines of the commands ahead of it as gate slots change hands.
A wait for a shared proof or checkout preparation follows that owner's current
step, including its own gate queue. The protection expires if those deadlines
pass without progress. A running command has its own execution deadline, even
when silent. Output never extends that deadline. Stops still interrupt the
wait or command.
Completion/extraction retries never resubmit already-admitted work, and admission
retries reuse one idempotency key.
Linked children are explicitly moved into and verified against their worktrees
before any role prompt; host requests and cancellation are bounded to 30 seconds,
and informational delivery errors are reported without invalidating landed work.
