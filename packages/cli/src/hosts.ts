/** The hosts an install serves, as a person names them, and where their programs are found. */
import { PATH_KEY } from "@makina/core/externalKeys.ts"
import { executionPathVariables } from "@makina/core/runShell.ts"

/** Which host an install or uninstall serves: Claude Code, OpenCode, or both. */
type HostChoice = "claude" | "opencode" | "all"

/** Every host choice, in the order help and refusals name them. */
const HOST_CHOICES: readonly HostChoice[] = ["claude", "opencode", "all"]

/** The program each host is started as, which is also its name on the command line. */
const HOST_PROGRAMS = ["claude", "opencode"] as const

/** One host's program. */
type HostProgram = (typeof HOST_PROGRAMS)[number]

/** Each host as a person reads it. */
const HOST_NAMES: Readonly<Record<HostProgram, string>> = {
  claude: "Claude Code",
  opencode: "OpenCode",
}

/** The host choice `word` names, or undefined when it names none. */
function parseHostChoice(word: string): HostChoice | undefined {
  return HOST_CHOICES.find((choice) => choice === word)
}

/** Whether `choice` serves the host `program`. */
function servesHost(choice: HostChoice, program: HostProgram): boolean {
  return choice === "all" || choice === program
}

/** Finds a program by name on a search path, as `Bun.which` does; undefined when there is none. */
type ProgramFinder = (program: string) => Promise<string | undefined>

/**
 * Finds a program where makina's own commands find it: on the person's login-shell `PATH`, then on this process's,
 * the search path every command the host runs is given (see executionPathVariables).
 */
async function findProgram(program: string): Promise<string | undefined> {
  const { [PATH_KEY]: path } = await executionPathVariables()
  return Bun.which(program, Object.fromEntries([[PATH_KEY, path]])) ?? undefined
}

export type { HostChoice, ProgramFinder }
export { findProgram, HOST_CHOICES, HOST_NAMES, HOST_PROGRAMS, parseHostChoice, servesHost }
