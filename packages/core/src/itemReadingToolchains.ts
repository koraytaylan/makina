/**
 * The toolchain facts a reader's reply is judged by, the same two the plan record is refused for
 * later: a declared program that resolves to nothing, and a check that runs a program installed
 * under the home directory which the toolchains leave out. Judged at the reply, the reader that
 * caused one is told in its own format correction.
 */
import type { ReadCheck } from "./itemReadingTypes.ts"
import { toolchainFacts } from "./toolchains.ts"
import type { Gate } from "./types.ts"

/** The login environment a reply's toolchains are judged against: its `PATH` and home. */
type LoginVariables = Readonly<Record<string, string | undefined>>

/** The commands an item reader's reply makes the item run beside the configured gates. */
interface ItemCommands {
  readonly toolchains: readonly string[]
  readonly setup: readonly ReadCheck[]
  readonly baseline: ReadCheck
  readonly checks: readonly ReadCheck[]
}

/**
 * Why the item reader's toolchains cannot serve the item on this machine: a name that is no program
 * on the login `PATH`, and a program installed under the home directory that a check, or a
 * configured gate, runs and the toolchains leave out.
 */
async function itemToolchainIssues(
  reading: ItemCommands,
  gates: readonly Gate[],
  variables: LoginVariables,
): Promise<string[]> {
  const facts = await toolchainFacts(
    {
      toolchains: reading.toolchains,
      commands: [...gates, ...reading.setup, reading.baseline, ...reading.checks],
    },
    variables,
  )
  const gateNames = new Set(gates.map((gate) => gate.name))
  return [
    ...facts.unresolved.map(
      (name) =>
        `toolchains names '${name}', which is no program on this machine's login PATH; name only installed programs, and run a tool the repository installs for itself through its package manager`,
    ),
    ...facts.undeclared.map(({ program, check }) => {
      let holder = "check"
      if (gateNames.has(check)) {
        holder = "the configured gate"
      }
      return `${holder} '${check}' runs '${program}', which is installed under the home directory; add it to toolchains`
    }),
  ]
}

/**
 * Why a part reader's checks cannot run in the item's shell: a program installed under the home
 * directory that is not among the item's `toolchains`, which a task cannot add to.
 */
async function partToolchainIssues(
  checks: readonly ReadCheck[],
  toolchains: readonly string[],
  variables: LoginVariables,
): Promise<string[]> {
  const facts = await toolchainFacts({ toolchains, commands: checks }, variables)
  return facts.undeclared.map(
    ({ program, check }) =>
      `check '${check}' runs '${program}', which is installed under the home directory and is not among the item's toolchains (${toolchains.join(", ")}); run the check with one of those`,
  )
}

export type { ItemCommands, LoginVariables }
export { itemToolchainIssues, partToolchainIssues }
