/**
 * What the Now view says about every way makina starts work: each slash command of both hosts, each
 * tool a model can call, and each piece of work a host holds in the background. An entry either names
 * the tests that show the work on the view, or says why there is nothing to show. It is the one place
 * this is decided (`CONTRIBUTING.md`, "User-facing behavior"); `viewClassification.test.ts` fails when
 * a command, a tool or a background site has no entry, or an entry names a test that is gone.
 */

/** A test, as `<file from the repository root> :: <its title>`. */
type Proof = `${string} :: ${string}`

/** How one way of starting work stands on the view. */
type ViewStanding =
  /** It takes long enough to see: these tests read the view while it runs. */
  | { readonly shows: readonly [Proof, ...Proof[]] }
  /** It ends at once, or draws nothing of its own, for this reason. */
  | { readonly instant: string }

const APPROVAL: Proof =
  "packages/opencode/test/nowViewApprovalOutcome.test.ts :: an approval under way says what it does and offers its stop, not another approval"
const AUTO: Proof =
  "packages/opencode/test/nowViewAutoMode.test.ts :: the Now view carries auto mode with its stop, and keeps why it ended"
const PLANNING: Proof =
  "packages/opencode/test/nowViewPlanning.test.ts :: a discovery says what runs, offers its stop, and the stop aborts its roles"
const CHAT_PLANNING: Proof =
  "packages/opencode/test/nowViewChatPlanning.test.ts :: a chat-led planning between steps waits for its chat, and its stop ends it for good"
const REPAIR: Proof =
  "packages/opencode/test/nowViewRepair.test.ts :: a repair is on screen and stoppable while it is admitted, before its targets are settled"
const RUN: Proof =
  "packages/opencode/test/nowViewExecution.e2e.test.ts :: a resumed run reads as starting through its proof and its setup, and names what follows its tasks"
const RESUME: Proof =
  "packages/core/test/nowViewResume.test.ts :: a run a host is about to resume reads as resuming, and hands over to its admission"
const ITEM_RUN: Proof =
  "packages/opencode/test/watchShown.test.ts :: the run of one item says which item it implements and not that it watches"
const WATCH: Proof =
  "packages/opencode/test/watchShown.test.ts :: a watch at a step says it works, names the step and its age, and offers to stop"
const WATCH_STOP: Proof =
  "packages/opencode/test/watchShown.test.ts :: a watch asked to stop says it is stopping until it ended"
const WATCH_NOT_RESUMED: Proof =
  "packages/opencode/test/watchEndShown.test.ts :: a watch that was on and cannot resume says so, with how to start it again"
const SOURCE_CHECK: Proof =
  "packages/core/test/intakeShown.test.ts :: the watch tool's proof of a source shows while the tracker is asked, and is gone after it"
const SETUP: Proof =
  "packages/core/test/initShown.test.ts :: a setup that waits for an answer says so, and leaves nothing behind"
const STOPPING: Proof =
  "packages/opencode/test/nowViewRepair.test.ts :: a repair of several plans is one block that names the others and shows Stopping"
const ROLE_ROWS: Proof =
  "packages/core/test/nowViewRun.test.ts :: implementing: a task in a scoped review beside a gate that waits for a slot"

/** The background holds of one source file and what the view shows of them. */
interface HoldSites {
  readonly sites: number
  readonly views: ViewStanding
}

/** Every slash command either host registers, by its name. */
const COMMAND_VIEWS: ReadonlyMap<string, ViewStanding> = new Map<string, ViewStanding>([
  ["makina", { instant: "it opens or prints the view itself" }],
  ["makina-approve", { shows: [APPROVAL] }],
  ["makina-architect-model", { instant: "it saves one setting through a picker" }],
  ["makina-config", { instant: "it reads or writes the settings file" }],
  ["makina-developer-model", { instant: "it saves one setting through a picker" }],
  ["makina-implement", { shows: [RUN, ITEM_RUN, AUTO] }],
  ["makina-init", { shows: [SETUP] }],
  ["makina-mod-request", { instant: "the mod's own read of the view" }],
  ["makina-model", { instant: "it saves one setting" }],
  ["makina-model-reset", { instant: "it removes saved settings" }],
  ["makina-plan", { shows: [PLANNING] }],
  ["makina-repair", { shows: [REPAIR] }],
  ["makina-retry-task", { shows: [RUN] }],
  ["makina-reviewer-model", { instant: "it saves one setting through a picker" }],
  ["makina-stop", { instant: "it only asks; what it stops says so on its own block" }],
  ["makina-stop-plan", { instant: "it only asks; what it stops says so on its own block" }],
  ["makina-watch", { shows: [WATCH, WATCH_STOP, WATCH_NOT_RESUMED] }],
])

/** Every tool a model can call, by its name. */
const TOOL_VIEWS: ReadonlyMap<string, ViewStanding> = new Map<string, ViewStanding>([
  ["config", { instant: "it reads or writes the settings file" }],
  ["host_hello", { instant: "the mod asks where the engine listens" }],
  ["implement", { shows: [RUN] }],
  ["plan", { shows: [CHAT_PLANNING, PLANNING] }],
  ["repair", { shows: [REPAIR] }],
  ["repair_feedback", { instant: "it answers a repair that is already on the view" }],
  ["validate_plan", { instant: "it reads the plan's files and runs no proof" }],
  ["verify", { shows: [ROLE_ROWS] }],
  ["watch", { shows: [SOURCE_CHECK, WATCH] }],
])

/**
 * Every source file that holds work in the background for a host's lifetime (`lifetime.hold`), with
 * how many sites it has: a new site needs a new count here, and so a decision.
 */
const BACKGROUND_VIEWS: ReadonlyMap<string, HoldSites> = new Map<string, HoldSites>([
  [
    "packages/core/src/directWorkflows.ts",
    {
      sites: 3,
      views: { shows: [PLANNING, REPAIR] },
    },
  ],
  [
    "packages/core/src/plugin.ts",
    {
      sites: 3,
      // The third is the sweep of old journal files, which no person asked for.
      views: { shows: [RESUME, WATCH_NOT_RESUMED] },
    },
  ],
  ["packages/core/src/pluginAdmission.ts", { sites: 1, views: { shows: [RUN] } }],
  ["packages/core/src/pluginAdmissionRepair.ts", { sites: 1, views: { shows: [REPAIR] } }],
  ["packages/core/src/pluginApprovalCommand.ts", { sites: 1, views: { shows: [APPROVAL] } }],
  ["packages/core/src/pluginAutoImplement.ts", { sites: 1, views: { shows: [AUTO] } }],
  ["packages/core/src/pluginImplementStart.ts", { sites: 1, views: { shows: [RUN] } }],
  ["packages/core/src/pluginRunReport.ts", { sites: 1, views: { shows: [RUN, STOPPING] } }],
  ["packages/core/src/watch.ts", { sites: 1, views: { shows: [WATCH, ITEM_RUN] } }],
])

export type { Proof, ViewStanding }
export { BACKGROUND_VIEWS, COMMAND_VIEWS, TOOL_VIEWS }
