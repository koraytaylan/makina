/** The commands a task's Done when names that no approved check runs, so no role could ever prove them. */
import type { Gate, Plan, Task } from "./types.ts"

/** An inline code span of a Done when, capturing its text. */
const CODE_SPAN_PATTERN = /`(?<span>[^`\n]+)`/gu
/** Shell quoting, which changes no word a command is compared by. */
const QUOTE_PATTERN = /["']/gu
/** Where one simple command ends inside a shell text: an operator, a grouping, a redirection or a line end. */
const COMMAND_END_PATTERN = /\d*[<>]+&?\d*|[|&;()\n]+|\$\(/gu
/** A run of whitespace between the words of a command. */
const WHITESPACE_RUN_PATTERN = /\s+/u
/** The word that stands for the end of a simple command in a compared word list. */
const COMMAND_END = "\u0000"
/** A word of quoted output (`error: ...`, `test result: ok`), which no command spells. */
const OUTPUT_LABEL_PATTERN = /:$/u
/** Fewest words a code span has when it is a command and not a mention of a program. */
const MINIMUM_COMMAND_WORDS = 2

/** The plan-level proofs and programs a task's Done when is read against. */
type PlanProofContext = Pick<Plan, "checks" | "setupChecks" | "toolchains">

/**
 * The words a command is compared by: quoting removed, each command end marked, and options
 * dropped, so `cargo test -q -p a` and `cargo test -p a` compare equal while an extra argument,
 * which narrows what runs, does not.
 */
function comparedWords(command: string): string[] {
  return command
    .replace(QUOTE_PATTERN, "")
    .replace(COMMAND_END_PATTERN, ` ${COMMAND_END} `)
    .split(WHITESPACE_RUN_PATTERN)
    .filter((word) => word !== "" && !word.startsWith("-"))
}

/** Whether `ran` runs `named` whole: its words in order, ending where a command of `ran` ends. */
function runsWhole(ran: readonly string[], named: readonly string[]): boolean {
  for (let start = 0; start + named.length <= ran.length; start += 1) {
    const end = start + named.length
    if (
      named.every((word, offset) => ran[start + offset] === word) &&
      (end === ran.length || ran[end] === COMMAND_END)
    ) {
      return true
    }
  }
  return false
}

/**
 * The commands in `task`'s Done when that no approved check runs. A code span is a command when
 * it has at least two words, starts with one of the plan's declared toolchains and carries no
 * word ending in a colon, which marks quoted output. It is proved
 * when a command the host runs for this task (its own checks and setup, or the plan tier) runs
 * it whole, options aside: a check that runs it with a further argument proves less than it names.
 */
function unprovedDoneWhenCommands(
  task: Task,
  planTier: readonly Gate[],
  programs: ReadonlySet<string>,
): string[] {
  const ran = [...(task.checks ?? []), ...(task.setupChecks ?? []), ...planTier].map((gate) =>
    comparedWords(gate.command),
  )
  const unproved: string[] = []
  for (const [, span] of task.doneWhen.matchAll(CODE_SPAN_PATTERN)) {
    const command = (span ?? "").trim().split(WHITESPACE_RUN_PATTERN).join(" ")
    const [program, ...rest] = command.split(" ")
    const named = comparedWords(command)
    if (
      rest.length + 1 >= MINIMUM_COMMAND_WORDS &&
      program !== undefined &&
      programs.has(program) &&
      !rest.some((word) => OUTPUT_LABEL_PATTERN.test(word)) &&
      !ran.some((words) => runsWhole(words, named)) &&
      !unproved.includes(command)
    ) {
      unproved.push(command)
    }
  }
  return unproved
}

/**
 * One issue per task whose Done when names a command that no approved check runs. No role has a
 * shell for it and the host runs approved checks only, so such a criterion can never be proved:
 * the task would be developed, consulted on and reviewed until its budgets are spent. A task
 * that declares no check of its own is proved by the configured gates alone, whose commands
 * need not spell what they run, so it is not judged; nor is a plan that declares no toolchains.
 * @param gates The configured repository gates, when the caller knows them; they also prove a
 * command, at the tier they run in.
 */
function doneWhenProofIssues(
  tasks: readonly Task[],
  plan: PlanProofContext,
  gates: readonly Gate[] = [],
): string[] {
  const programs = new Set(plan.toolchains ?? [])
  const planTier = [...(plan.checks ?? []), ...(plan.setupChecks ?? []), ...gates]
  return tasks.flatMap((task) => {
    if ((task.checks ?? []).length === 0) {
      return []
    }
    const unproved = unprovedDoneWhenCommands(task, planTier, programs)
    if (unproved.length === 0) {
      return []
    }
    const named = unproved.map((command) => `\`${command}\``).join(", ")
    return [
      `task '${task.id}': the Done when names ${named}, which no approved check runs — declare the exact command as one of the task's checks (or as a PLAN.md check when it judges the combined tree), or name the check that proves it instead`,
    ]
  })
}

export type { PlanProofContext }
export { doneWhenProofIssues }
