/** The commands a task's Done when names that no approved check runs, so no role could ever prove them. */
import { ASSIGNMENT, COMMAND_PREFIXES, PREFIX_ARGUMENT } from "./toolchainCommands.ts"
import type { Gate, Plan, Task } from "./types.ts"

/** An inline code span of a Done when, capturing its text. */
const CODE_SPAN_PATTERN = /`(?<span>[^`\n]+)`/gu
/** Plain shell words (including quoted parts), control operators and redirects with one target. */
const SHELL_TOKEN =
  /[ \t]+|#[^\n]*|(?<end>[|;&()\n])|(?<redirect>\d*(?:>>|[<>]&?)[ \t]*)?(?<word>(?:[^ \t\n|;&()<>"'\\`]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+)|(?<unsupported>.)/gu
const QUOTED_WORD = /^(?:'(?<single>[^']*)'|"(?<double>[^"\\]*)")$/u
const QUOTED_SUBSTITUTION = /^"\$\((?<body>[^()]*)\)"$/u
const SHELL_PROGRAM = /^(?:\/bin\/)?(?:ba|da|z)?sh$/u
const CARGO_OUTPUT = new Set(["-q", "--quiet", "--message-format=short"])
/** A run of whitespace between the words of a command. */
const WHITESPACE_RUN_PATTERN = /\s+/u
/** A word of quoted output (`error: ...`, `test result: ok`), which no command spells. */
const OUTPUT_LABEL_PATTERN = /:$/u
/** Fewest words a code span has when it is a command and not a mention of a program. */
const MINIMUM_COMMAND_WORDS = 2

/** The plan-level proofs and programs a task's Done when is read against. */
type PlanProofContext = Pick<Plan, "checks" | "setupChecks" | "toolchains">

/** Keep quoted text in its own argument. A redirect consumes its target, never the following flags. */
function simpleCommands(command: string): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  for (const token of command.matchAll(SHELL_TOKEN)) {
    const { word, end, unsupported, redirect } = token.groups ?? {}
    if (unsupported) {
      return []
    }
    if (end) {
      commands.push(words)
      words = []
      // Words following a substitution still belong to the outer command.
      if (end === ")") {
        words.push(end)
      }
    } else if (word && !redirect) {
      words.push(word)
    }
  }
  return [...commands, words]
}

/** Strip only prefixes that invoke the next program. In particular, `command -v` merely looks it up. */
function executable(words: string[]): string[] {
  let index = 0
  while (index < words.length) {
    const word = words[index]
    if (word === "!" || ASSIGNMENT.test(word)) {
      index += 1
    } else if (COMMAND_PREFIXES.has(word)) {
      index += 1
      if (word === "env" && words[index] === "-i") {
        index += 1
      } else if (word === "timeout" && PREFIX_ARGUMENT.test(words[index])) {
        index += 1
      }
    } else {
      break
    }
  }
  return words.slice(index).map(unquote)
}

function unquote(word: string): string {
  const quoted = QUOTED_WORD.exec(word)?.groups
  return quoted?.single ?? quoted?.double ?? word
}

/** Output controls belong to Cargo, never to a program it calls after `--`. */
function comparedWords(words: string[]): string[] {
  const [program, subcommand] = words
  if (program !== "cargo" || (subcommand !== "test" && subcommand !== "clippy")) {
    return words
  }
  const delimiter = words.indexOf("--")
  return words.filter((word, i) => (delimiter >= 0 && i >= delimiter) || !CARGO_OUTPUT.has(word))
}

/** Only read quoted text as a command inside a substitution or a shell's script argument. */
function checkCommands(command: string): string[][] {
  return simpleCommands(command).flatMap((words) => {
    const argv = executable(words)
    const [program, option, script] = argv
    const scripts: string[] = []
    if (SHELL_PROGRAM.test(program) && (option === "-c" || option === "-lc") && script) {
      scripts.push(script)
    }
    for (const word of words) {
      const body = QUOTED_SUBSTITUTION.exec(word.replace(ASSIGNMENT, ""))?.groups?.body
      if (body) {
        scripts.push(body)
      }
    }
    return [argv, ...scripts.flatMap(simpleCommands).map(executable)].map(comparedWords)
  })
}

/** A compound criterion must match the entire check. A single command can be a step of it. */
function runsWhole(commands: readonly string[][], command: string): boolean {
  const parts = simpleCommands(command)
  if (parts.length !== 1) {
    return false
  }
  const named = comparedWords(parts[0].map(unquote))
  return commands.some(
    (words) => words.length === named.length && named.every((word, i) => words[i] === word),
  )
}

/**
 * The commands in `task`'s Done when that no approved check runs. A code span is a command when
 * it has at least two words, starts with one of the plan's declared toolchains and carries no
 * word ending in a colon, which marks quoted output. It is proved
 * when a command the host runs for this task (its own checks and setup, or the plan tier) runs
 * it whole, including options that change what runs.
 */
function unprovedDoneWhenCommands(
  task: Task,
  planTier: readonly Gate[],
  programs: ReadonlySet<string>,
): string[] {
  const ran = [...(task.checks ?? []), ...(task.setupChecks ?? []), ...planTier].map((gate) =>
    gate.command.trim(),
  )
  const commands = ran.flatMap(checkCommands)
  const unproved: string[] = []
  for (const [, span] of task.doneWhen.matchAll(CODE_SPAN_PATTERN)) {
    const command = (span ?? "").trim()
    const [program, ...rest] = command.split(WHITESPACE_RUN_PATTERN)
    if (
      rest.length + 1 >= MINIMUM_COMMAND_WORDS &&
      program !== undefined &&
      programs.has(program) &&
      !rest.some((word) => OUTPUT_LABEL_PATTERN.test(word)) &&
      !ran.includes(command) &&
      !runsWhole(commands, command) &&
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
