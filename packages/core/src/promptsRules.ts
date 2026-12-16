import { HOST_CONFIGURATION_NAMES } from "./hostConfigurationPaths.ts"
import { MAKINA_PERMISSIONS, permissionCallName, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import type { ToolCalling } from "./types.ts"

/** The host's build and scratch directory fact, which every role that runs checks is told once. */
const HOST_BUILD_AND_SCRATCH_FACT =
  "The host sets CARGO_TARGET_DIR to a worktree-specific cache and TMPDIR to private scratch space for its own check execution"

/** The soak-test clause of the bounded-command rule, shared by every role that runs commands. */
const SOAK_TIMEOUT_CLAUSE = "including hours for approved soak tests"

/** The polling clause: checks are awaited, never backgrounded, slept on or deferred to a later report. */
const SLEEP_POLLING_CLAUSE =
  "never start a background process, never use sleep-based polling, and never end your turn with a promise to report later"

/** The named-test clause: a zero-test run is never accepted as proof. */
const ZERO_TEST_SUCCESS_CLAUSE =
  "the expected named tests actually ran rather than accepting a zero-test success"

/**
 * Host-owned execution rules shared by shell-free developer and reviewer roles:
 * verification may be expensive, but must prove the named tests ran against
 * this checkout, and only named host-approved checks may run.
 */
function sharedExecutionRules(toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `- ${HOST_BUILD_AND_SCRATCH_FACT}; never request a check that unsets them, switches to a shared target directory, or hardlinks sibling build artifacts.
- Raw shell execution is denied for non-architect factory roles; use ${verify} for host-approved checks only, never another tool or interpreter to bypass this boundary.
- The host owns every bounded, observable foreground command and configured timeout, ${SOAK_TIMEOUT_CLAUSE}; run a heavy check once after related edits are finished, not after each edit.
- ${verify} accepts only a host-approved check's name (or ${VERIFY_ALL_ARGUMENT}=true), not arbitrary command text; when your packet does not already name your checks, list them once with ${verify} and never again, and if the Done when requires execution not covered by an approved check or supplied host evidence, report it as a blocker, never silently replace or skip that proof.
- Read the factory gate configuration as needed; missing configuration for any repository-mandated check is a blocker, not permission to launch it yourself or silently omit it.
- Use host-recorded actual output; identical inputs (declared, or else the whole checkout) reuse evidence, and changed inputs invalidate it; reviewers consume host evidence instead of independently rerunning suites.
- All checks are awaited by the host; ${SLEEP_POLLING_CLAUSE}.
- Verify ${ZERO_TEST_SUCCESS_CLAUSE}.`
}

/**
 * The rule for a check that judges more files than it names, told to whoever writes a task's
 * checks: a task can only pass a check by editing its touches.
 */
export const CHECK_REACH_RULE =
  "A task must be able to pass each of its checks by editing only its touches. A formatter or linter judges more files than its command names: a format check follows module declarations into the files they pull in, and a package-wide lint judges every file of the package. Run such a check on the baseline before you approve it, then either add every file it fails on to the task's touches, saying in a step that the task rewrites it, or scope the command so it cannot reach files outside the touches."

export const PREFLIGHT_SETUP_RULE =
  "Preflights start in a fresh checkout. A preflight that matches a PLAN.md check by name and definition runs the plan's setup_checks first. Other preflights must work without that setup. Use a dependency-free witness or provision required packages in the preflight command."

export const DONE_WHEN_RULE =
  "If the Done when spells a command in backticks, a task check or PLAN.md check must run the whole command with the same arguments and options. A check that only prints the command or runs a narrower selection proves less. You can name the check instead."

/** The memory clause: check before expensive jobs and never run memory-heavy work concurrently. */
export const MEMORY_BEFORE_JOBS_CLAUSE =
  "memory before expensive jobs, avoid concurrent memory-heavy work"

/**
 * The Code Mode calling rule: the `execute` code runs as a script, so a tool called only inside a function
 * the code never calls (`async function main() {...}`) runs nothing and returns `null`; a model that reads
 * that `null` as a pending effect repeats the call and polls files for it. The direct host needs no rule,
 * so it gets the empty string.
 */
export function codeModeCallRule(toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    return ""
  }
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `Code Mode runs your \`execute\` code as a script: call each tool at its top level with an explicit \`return await\` of the call path the catalog gives (for ${verify} as for any other tool), never only inside a function your code does not call; a declared \`main()\` that nothing calls runs no tool and returns \`null\`. A \`null\` result whose code ran no tool means the call was never made: correct the code once, and never repeat it unchanged or poll files to see whether it took effect.`
}

/** `rule` as one more line of a prompt, or nothing when the host needs no such rule. */
export function ruleLine(rule: string, bullet = ""): string {
  if (rule === "") {
    return ""
  }
  return `\n${bullet}${rule}`
}

/**
 * Tool economy shared by every factory role: each model step resends the whole
 * conversation, so independent lookups belong in one step, and on the Code Mode host
 * a tool call that never ran is corrected, not repeated.
 */
export function toolEconomyRule(toolCalling: ToolCalling): string {
  return `- Every tool step resends your whole conversation, so explore economically: issue independent reads, searches and listings together as parallel tool calls in one step, read only the line ranges you need, and do not re-read a file whose content you still have unchanged in context.${ruleLine(codeModeCallRule(toolCalling), "- ")}`
}

/** The checkout scope of every factory role, which the host enforces (CHECKOUT_ONLY_RULE). */
export function checkoutScopeRule(): string {
  return "- You reach only your own checkout: every path outside it (the repository's main working tree, other checkouts, the plugin, the host's state and your home directory beyond its installed toolchains) is refused to your file tools and absent from your shell, so never look there; everything you need is in this packet and the checkout."
}

/**
 * What every role that is given a checkout is told about host configuration (hostConfigurationPaths.ts), the one
 * spelling of it: a role that may change its checkout is told it is never the role's to change, and that the
 * empty read-only entries the host may put at the checkout's root are to be left alone; a role that only reads
 * (`readOnly`) is told only the second half, since nothing is its to change.
 */
export function hostConfigurationRule(readOnly = false): string {
  const names = HOST_CONFIGURATION_NAMES.map((name) => `\`${name}\``).join(", ")
  if (readOnly) {
    return `- Your shell may show empty, read-only entries named like host configuration (${names}) at the checkout's root; the host put them there and they are no part of the work you read, so do not report them.`
  }
  return `- Host configuration in your checkout (${names}, at any depth) is never yours to create, change, remove or rename: a person makes that change. Your shell may show empty, read-only entries of those names at the checkout's root; the host put them there, so leave them and do not report them.`
}

/** The touches rule: architects may roam within intent, developers are held to their exact files. */
export function touchesRule(architect: boolean): string {
  if (architect) {
    return "The `touches` list is a hint, not a limit; stay within the task's intent."
  }
  return "Your edits are limited to the exact files in `touches`: the host refuses any other edit and fails the gate for any changed path outside them. A change that needs another file means the task is under-scoped; stop and report it as a blocker."
}

/** Developer rules: edit-tool implementation plus the shared shell-free execution boundary. */
export function developerExecutionRules(toolCalling: ToolCalling): string {
  return `- Do exactly what the packet states and nothing else: do not deliberate, research beyond what your edits need, or weigh alternatives; take no initiative.
- Do not guess or work around anything. When something you need is missing, ambiguous, contradictory, outside your touches or refused by a tool, stop at once and report FAILED with what you found and what you need; an architect takes it from there with your edits in place. A refused path stays refused under every other spelling, so never try one.
- Use read/grep/glob and edit tools for implementation; finish related edits before requesting the focused task proof.
${checkoutScopeRule()}
${hostConfigurationRule()}
${toolEconomyRule(toolCalling)}
- A check you did not wait for is not evidence.
${sharedExecutionRules(toolCalling)}`
}

/** Reviewer rules: read-only inspection plus the shared shell-free execution boundary. */
export function reviewExecutionRules(toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `- Judge with read/grep/glob and named ${verify} checks only; never modify the working tree.
${checkoutScopeRule()}
${hostConfigurationRule(true)}
${toolEconomyRule(toolCalling)}
${sharedExecutionRules(toolCalling)}`
}

/** Architect tools are unrestricted; accepted progress still requires independent host evidence. */
export function architectExecutionRules(toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `${toolEconomyRule(toolCalling)}
- Your shell keeps the plan's declared toolchains (PLAN.md toolchains) and system tools only. When a program your work needs is missing (command not found), run the proof through ${verify}, whose gates run in the host, or report a plan blocker naming the program so an amendment adds it to PLAN.md toolchains; never hunt for it elsewhere.
- Architect exemption: no plugin-imposed tool-permission restrictions apply within your checkout; you may run raw shell diagnostics and, through configured gates, heavy/full suites when needed, regardless of task/integration scope; ${verify} exposes every configured gate, and missing gate configuration does not prevent you from running the necessary proof yourself.
- ${HOST_BUILD_AND_SCRATCH_FACT}; preserve these variables in every command and subprocess, never unset them or use shared sibling build artifacts.
${checkoutScopeRule()}
${hostConfigurationRule()}
- Run a configured gate through ${verify} (by name, or ${VERIFY_ALL_ARGUMENT}=true), never by retyping its command in shell: the host awaits it for its full configured deadline and reuses a passing proof for its own sweep of the identical checkout, so a shell copy only repeats the work. Use shell for targeted diagnostics (one test, one package, a search).
- Run each other proof with a bounded, observable foreground command and an explicit timeout, ${SOAK_TIMEOUT_CLAUSE}. Check ${MEMORY_BEFORE_JOBS_CLAUSE}.
- Diagnose the serious failure first, finish related edits, then select the proofs needed to establish the repair; reuse valid host evidence when sufficient, but rerun or broaden checks whenever the diagnosis requires it.
- Report real command output and exit codes; verify ${ZERO_TEST_SUCCESS_CLAUSE}.
- Await all commands before reporting; ${SLEEP_POLLING_CLAUSE}.
- Follow the assigned repair or review scope; tool access does not mark your work accepted or landed, and the host independently validates protected records and review snapshots.`
}
