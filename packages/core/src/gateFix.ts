/**
 * Host-applied gate fixes: a gate may carry one approved `fix` command (a
 * formatter for a formatter check) that the host alone runs when the gate fails
 * in a sweep that judges work. No model turn, retry or repair is spent on a
 * failure a deterministic command corrects.
 */
import { failAfterCleanup } from "./dispose.ts"
import type { GateResult, GateRunOptions } from "./gateResult.ts"
import { runGate } from "./gateRun.ts"
import { commandOptions, runGates, type SweepReporter, sweepReporter } from "./gates.ts"
import { revParse } from "./gitRepository.ts"
import { findSequentially, REPEAT, repeatSequentially } from "./sequential.ts"
import { SHARED_CONTROL_CHANGE, sharedControlDigest } from "./sharedGitState.ts"
import type { Gate } from "./types.ts"

/** One fix the host applied: the gate it belongs to and the approved command that ran. */
interface AppliedFix {
  gate: string
  command: string
}

/** A sweep's final results and every fix the host applied on the way to them. */
interface FixedSweep {
  results: GateResult[]
  fixes: AppliedFix[]
}

/** What a fixing sweep adds to a plain one. */
interface FixingSweepOptions extends GateRunOptions {
  /** Reconcile a task fix even if the command failed or was interrupted. */
  checkFix?: (fix: AppliedFix) => Promise<string | undefined>
  /** Runs before every pass of the sweep, optionally returning a fresh initial checkout snapshot. */
  beforePass?: () => Promise<string | undefined> | Promise<void>
  /** Runs before the first fix of a pass is applied, so a caller can record that fixes are under way. */
  beforeFixes?: () => Promise<void>
  /**
   * Judges and settles the fixes one pass applied before the sweep starts again
   * (a caller commits them there); a returned refusal ends the sweep failed.
   */
  settleFixes?: (fixes: readonly AppliedFix[]) => Promise<string | undefined>
}

/** A fix the host refused: why, and whether the fix itself broke a host boundary. */
interface FixRefusal {
  reason: string
  violation?: true
}

/** Whether `result` is a failure of the gate's own command, which its fix may correct. */
function isFixableFailure(gate: Gate, result: GateResult | undefined): boolean {
  return (
    gate.fix !== undefined &&
    result !== undefined &&
    !(result.passed || result.violation || result.preparation || result.timedOut)
  )
}

/**
 * Run `gate`'s fix command in `worktree`. The fix may rewrite project files,
 * which is its purpose; it may not fail, move HEAD or change the
 * {@link SHARED_CONTROL_CHANGE} every checkout of the repository shares.
 */
async function applyFix(
  gate: Gate & { fix: string },
  worktree: string,
  log: (message: string) => void,
  { signal, reporter }: { signal?: AbortSignal; reporter: SweepReporter },
): Promise<FixRefusal | undefined> {
  const [head, control] = await Promise.all([
    revParse(worktree, "HEAD"),
    sharedControlDigest(worktree),
  ])
  const fix: Gate = { name: `${gate.name} (fix)`, command: gate.fix, timeoutMs: gate.timeoutMs }
  await reporter.announce("fix", fix.name, fix.command)
  const { result } = await runGate(fix, worktree, log, {
    signal,
    ...commandOptions(reporter, "fix", fix.name, fix.command),
  })
  if ((await revParse(worktree, "HEAD")) !== head) {
    return {
      reason: `The approved fix of gate '${gate.name}' (${gate.fix}) moved HEAD; a fix may only rewrite project files.`,
      violation: true,
    }
  }
  if ((await sharedControlDigest(worktree)) !== control) {
    return {
      reason: `The approved fix of gate '${gate.name}' (${gate.fix}) changed the shared ${SHARED_CONTROL_CHANGE}; a fix may only rewrite project files.`,
      violation: true,
    }
  }
  if (!result.passed) {
    return { reason: `The approved fix of gate '${gate.name}' failed:\n${result.output}` }
  }
  return undefined
}

async function checkedFix(
  gate: Gate & { fix: string },
  worktree: string,
  log: (message: string) => void,
  options: {
    signal?: AbortSignal
    reporter: SweepReporter
    checkFix?: FixingSweepOptions["checkFix"]
  },
): Promise<FixRefusal | undefined> {
  const { checkFix } = options
  const fix = { gate: gate.name, command: gate.fix }
  let refusal: FixRefusal | undefined
  try {
    refusal = await applyFix(gate, worktree, log, options)
  } catch (error) {
    if (checkFix) {
      return failAfterCleanup(error, [() => checkFix(fix)], gate.name)
    }
    throw error
  }
  const outside = await checkFix?.(fix)
  if (outside === undefined) {
    return refusal
  }
  return { reason: [refusal?.reason, outside].filter(Boolean).join("\n"), violation: true }
}

/** `results` with the gate at `index` failed for `refusal`, keeping its own evidence. */
function refusedFix(results: GateResult[], index: number, refusal: FixRefusal): GateResult[] {
  return results.map((result, at) => {
    if (at !== index) {
      return result
    }
    return {
      ...result,
      passed: false,
      fixRefused: true as const,
      output: `${result.output}\n${refusal.reason}`,
      ...(refusal.violation && { violation: true }),
    }
  })
}

/** `results` with every gate the host fixed saying so, so the evidence names what changed the tree. */
function notedFixes(gates: readonly Gate[], results: GateResult[], fixes: readonly AppliedFix[]) {
  const commands = new Map(fixes.map((fix) => [fix.gate, fix.command]))
  return results.map((result, index) => {
    const command = commands.get(gates[index]?.name ?? "")
    if (command === undefined) {
      return result
    }
    return {
      ...result,
      output: `${result.output}\nThe host applied this gate's approved fix (${command}) to the checkout before this run.`,
    }
  })
}

/**
 * Run an ordered gate sweep, applying the approved fix of a gate whose own
 * command failed and then starting the sweep again from its first gate, so
 * every gate judges the tree the fix left. Each gate's fix is applied at most
 * once per call, which bounds the passes; a fix that fails, moves HEAD or
 * changes shared Git state, or that `settleFixes` refuses, ends the sweep with
 * that gate failed. A failure a host boundary detected, a failed setup or a
 * timeout is never fixed.
 */
function runGatesApplyingFixes(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: FixingSweepOptions = {},
): Promise<FixedSweep> {
  const { beforePass, beforeFixes, checkFix, settleFixes, ...sweep } = options
  const fixes: AppliedFix[] = []
  const attempted = new Set<string>()
  return repeatSequentially(async () => {
    const passSnapshot = await beforePass?.()
    let passSweep = sweep
    if (typeof passSnapshot === "string") {
      passSweep = { ...sweep, initialSnapshot: passSnapshot }
    }
    const results = await runGates(gates, worktree, log, passSweep)
    // A later violation invalidates the entire pass. A fix commit would also take the stray edits.
    if (results.some((result) => result.violation)) {
      return { results: notedFixes(gates, results, fixes), fixes }
    }
    const fixable = gates.flatMap((gate, index) => {
      if (attempted.has(gate.name) || !isFixableFailure(gate, results[index])) {
        return []
      }
      return [{ gate: gate as Gate & { fix: string }, index }]
    })
    if (fixable.length === 0) {
      return { results: notedFixes(gates, results, fixes), fixes }
    }
    const applied: AppliedFix[] = []
    await beforeFixes?.()
    const refused = await findSequentially(fixable, async ({ gate, index }) => {
      attempted.add(gate.name)
      const reporter = sweepReporter(sweep.onProgress, gates, index, sweep.onRunning)
      const refusal = await checkedFix(gate, worktree, log, {
        signal: sweep.signal,
        reporter,
        checkFix,
      })
      if (refusal !== undefined) {
        return { index, refusal }
      }
      log(`gate '${gate.name}': the host applied its approved fix (${gate.fix})`)
      applied.push({ gate: gate.name, command: gate.fix })
    })
    if (refused !== undefined) {
      return { results: refusedFix(results, refused.index, refused.refusal), fixes }
    }
    const [first] = fixable
    const unsettled = await settleFixes?.(applied)
    if (unsettled !== undefined && first !== undefined) {
      const refusal: FixRefusal = { reason: unsettled, violation: true }
      return { results: refusedFix(results, first.index, refusal), fixes }
    }
    fixes.push(...applied)
    return REPEAT
  })
}

export type { AppliedFix, FixedSweep }
export { runGatesApplyingFixes }
