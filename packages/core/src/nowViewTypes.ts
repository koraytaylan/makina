/**
 * The Now view both hosts draw: what is under way in one checkout, in the order a person should read
 * it, with every word final. It is plain JSON data (strings, numbers, booleans, arrays and records),
 * so a host sends it through a text wire as it is. Clocks are text already formatted (never a time of
 * day); tones, states and kinds are closed unions of words, so a host chooses layout and color and no
 * wording. Text that came from a tracker, a reader or a failure is cut to one bounded printable line,
 * and none of the view is given to a model.
 */
import type { IntakeSourceKind } from "./intakeRecordShape.ts"
import type { RunTaskTally } from "./runTaskView.ts"
import type { TrackerDestination } from "./workSource.ts"

/** What the work is doing for its color: host work, waiting on something, a repair, or a stop that needs a person. */
type NowTone = "work" | "wait" | "repair" | "failed"

type NowBlockState = "needs you" | "repairing" | "working" | "in review"
type NowState = NowBlockState | "watching" | "auto" | "idle"

/**
 * A step of a rail. Work read from a tracker item runs `read, approve, implement, gates, [in review],
 * closed or landed`; a plan's own run starts at `implement` and ends at `landed`; a proposal no
 * item owns runs `plan, approve`.
 */
type NowStep =
  | "plan"
  | "read"
  | "approve"
  | "implement"
  | "gates"
  | "in review"
  | "closed"
  | "landed"
  /** The one step of a repair that names no plan and no planning batch. */
  | "repair"

/** The steps of a piece of work, the index of the current one and its tone. */
interface NowRail {
  readonly steps: readonly NowStep[]
  readonly current: number
  readonly tone: NowTone
}

/** The tracker item a piece of work comes from. */
interface NowItemRef {
  readonly key: string
  /** The key as a person says it: `#128` for a numbered issue, the key itself for a Jira issue. */
  readonly label: string
  readonly title: string
  readonly source: IntakeSourceKind
  /** `github issue`, `gitlab issue`, `azure work item` or `jira issue`. */
  readonly sourceLabel: string
  readonly url: string
}

/** A plan of the repository. */
interface NowPlanRef {
  readonly slug: string
  readonly title: string
}

/**
 * What a block is about, drawn as label, bold title and, at the right, `aside`: the source of the
 * item (`github issue`) until a plan exists for the work, the plan's slug from then on. `label` is
 * the item's `#128`, absent for a plain plan.
 */
interface NowSubject {
  readonly label?: string
  readonly title: string
  readonly aside?: string
  readonly item?: NowItemRef
  readonly plan?: NowPlanRef
}

type RunActionKind = "approve" | "start" | "resume" | "stop" | "retry" | "item" | "check"
type NowActionKind =
  | RunActionKind
  | "repair"
  | "log"
  | "plans"
  | "plan"
  | "dismiss"
  /** Start the watch of the repository, and stop the one that runs. */
  | "watch"
  | "unwatch"

/** One action, as data: `actionCommand` in `nowAction.ts` says the command it runs, or that it opens a view. */
interface NowAction {
  readonly kind: NowActionKind
  readonly label: string
  readonly primary: boolean
  readonly plan?: string
  readonly task?: string
  /** Failed runnable tasks at display time. The live run can end before confirmation. */
  readonly failedCount?: number
  /** The argument of an approval or a repair: the planning branch, a legacy draft's reference, or a proposal's reference. */
  readonly target?: string
  /** On a `stop` action only: what to ask before it, when the stop interrupts no run. */
  readonly question?: string
  readonly item?: string
  readonly destination?: TrackerDestination
  /** On an `approve` action only: the batch holds exactly one plan, so a host may offer to approve and start it in one step. */
  readonly start?: true
}

/** Where an agent row stands. `next` is the faint row of the reviewer who comes after a correction, a repair or an answer. */
type NowAgentState = "queued" | "running" | "done" | "failed" | "stopped" | "next"

/** One agent at work in a card: a role session, a gate or a reader. `tag` marks a replaced reader and a task read again. */
interface NowAgent {
  readonly id: string
  readonly kind: "role" | "gate" | "reader"
  readonly name: string
  readonly note?: string
  readonly state: NowAgentState
  readonly clock?: string
  readonly tag?: "fresh" | "again"
}

/** One named step of a card's track and where it stands. */
interface NowTrackStep {
  readonly name: string
  readonly state: "done" | "current" | "pending" | "failed"
}

/**
 * A card: one piece of work in flight, or one that needs a person. `plan`, `task` and `item` say
 * what it belongs to (a press on a task card opens its log); `tag` is the task's position in its plan
 * (`03`), `ref` its sub-item, `stage` the stage word and `who` its round or attempt and model. `elapsed` and `tokens` are
 * what the card has spent in all; `clock` is the time in its stage.
 */
interface NowCard {
  readonly id: string
  readonly tone: NowTone
  readonly title: string
  readonly subtitle?: string
  readonly tag?: string
  /** The sub-item the task was read from, as a person says it (`#131`). */
  readonly ref?: string
  readonly plan?: string
  readonly task?: string
  readonly item?: string
  readonly clock?: string
  readonly stage: string
  readonly who?: string
  readonly elapsed?: string
  readonly tokens?: string
  readonly track?: readonly NowTrackStep[]
  readonly agents: readonly NowAgent[]
  /** Agent rows the card holds and does not list. */
  readonly moreAgents: number
  readonly cause?: string
  /** Up to two newest log lines, oldest first. */
  readonly log: readonly string[]
  readonly actions: readonly NowAction[]
}

/** The mark of a row: what a task or an item is doing, or that it waits or was left out. */
type NowMark = "pending" | "running" | "done" | "failed" | "stopped" | "left" | "waiting"

/** One row of a list. `tag`, `ref` and `note` are its short columns, `detail` its dim second line. */
interface NowRow {
  readonly id: string
  readonly mark: NowMark
  readonly label: string
  readonly tag?: string
  readonly ref?: string
  readonly note?: string
  readonly detail?: string
  readonly clock?: string
  readonly tokens?: string
  readonly plan?: string
  readonly task?: string
  readonly item?: string
  readonly url?: string
  readonly actions: readonly NowAction[]
}

/** Every section a block or the view lists. */
type NowSectionId =
  | "needs-you"
  | "working"
  | "verification"
  | "plan"
  | "up-next"
  | "after-repair"
  | "failed"
  | "not-started"
  | "planning"
  | "waiting"
  | "done"
  | "left-out"
  | "also-waiting"
  | "parked"
  | "blocked"
  | "for-watch"
  | "next"
  | "manual-start"
  /** The other plans one operation works on beside the block's own. */
  | "included"
  /** What an operation asked the person and waits for. */
  | "questions"

/** A list under a heading with its count. `count` includes what `more` says was cut. */
type NowSection =
  | {
      readonly kind: "cards"
      readonly id: NowSectionId
      readonly title: string
      readonly count: number
      readonly more: number
      readonly cards: readonly NowCard[]
    }
  | {
      readonly kind: "rows"
      readonly id: NowSectionId
      readonly title: string
      readonly count: number
      readonly more: number
      readonly rows: readonly NowRow[]
    }

/** How far a plan's tasks have come: the tally the bar is drawn from, and the counts under it. */
interface NowProgress {
  /** Tasks done of all, as `2/7`. */
  readonly counter: string
  readonly done: number
  readonly failed: number
  readonly working: number
  readonly total: number
  readonly tally: RunTaskTally
  /** Tokens spent so far, as `412.0k`. */
  readonly tokens?: string
}

/** One piece of work under way. `headline` and `sentence` are the one line under its rail; `clock` is how long its step has run. */
interface NowBlock {
  readonly id: string
  readonly state: NowBlockState
  readonly subject: NowSubject
  readonly rail: NowRail
  readonly headline: string
  readonly sentence: string
  /** Why nothing runs for this block yet, as `the chat's next planning step continues it`; absent while it runs or needs a person. */
  readonly waits?: string
  readonly clock?: string
  readonly progress?: NowProgress
  readonly sections: readonly NowSection[]
  readonly actions: readonly NowAction[]
}

/** The first block as one line for a status band. */
interface NowBand {
  readonly subject: string
  readonly step: NowStep
  readonly tone: NowTone
  /** `needs you: approve the plan`, or the block's sentence, or `3 working` beside the bar. */
  readonly text: string
  readonly progress?: Pick<NowProgress, "counter" | "tally" | "working">
}

/** The watch as the view says it. */
interface NowWatch {
  readonly kind: "off" | "on" | "resumes" | "unverified" | "unreadable"
  /** `Watching GitHub issues of owner/name · next look in 42s`, or why it is not; empty when it is off. */
  readonly text: string
  /** `Last: <what it did>`, when it did something. */
  readonly last?: string
  /** The stop of a watch that runs. */
  readonly actions?: readonly NowAction[]
}

/** What the view says when nothing is running. */
interface NowIdle {
  readonly headline: string
  readonly lines: readonly string[]
}

/** The counts of the two tabs beside the view; `items` only when the settings name a tracker. */
interface NowCounts {
  readonly plans: number
  readonly items?: number
}

/** The whole view. */
interface NowView {
  readonly state: NowState
  readonly blocks: readonly NowBlock[]
  /** Blocks the view holds and does not list. */
  readonly moreBlocks: number
  /** The quiet lists: also waiting for you, parked, waiting on others, waiting for the watch, blocked and next. */
  readonly quiet: readonly NowSection[]
  /** Present exactly when there is no block. */
  readonly idle?: NowIdle
  /** The line under the view: what the person may press or type next. */
  readonly hint: string
  readonly counts: NowCounts
  readonly band?: NowBand
  readonly watch: NowWatch
  /** What could not be read, one line each; the view shows what it could. */
  readonly failures: readonly string[]
  /** One line, present only while auto mode runs. */
  readonly auto?: string
  /** Why a host opens its sidebar: `<block id>|work` or `<block id>|needs`, once for each reason it has not seen. */
  readonly opens: readonly string[]
}

export type {
  NowAction,
  NowActionKind,
  NowAgent,
  NowAgentState,
  NowBand,
  NowBlock,
  NowBlockState,
  NowCard,
  NowCounts,
  NowIdle,
  NowItemRef,
  NowMark,
  NowPlanRef,
  NowProgress,
  NowRail,
  NowRow,
  NowSection,
  NowSectionId,
  NowState,
  NowStep,
  NowSubject,
  NowTone,
  NowTrackStep,
  NowView,
  NowWatch,
}
