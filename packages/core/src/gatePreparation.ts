import { failedExecution, type GateExecution } from "./gateFingerprint.ts"
import { preparationState, preparationViolation } from "./gateGuard.ts"
import { commandOptions, type SweepReporter } from "./gateProgress.ts"
import type { GateResult } from "./gateResult.ts"
import { runGate } from "./gateRun.ts"
import { proofEnvironment, proofRead } from "./proofDigest.ts"
import { findSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import type { Gate } from "./types.ts"
import type { coordinatedPreparation } from "./verificationRegistry.ts"
import { unkeyableInputs } from "./verifiedGate.ts"

interface SetupOptions {
  signal?: AbortSignal
  reporter: SweepReporter
  preparation: ReturnType<typeof coordinatedPreparation>
  readOnly: boolean
  snapshot?: string
}

interface SetupRead {
  setup: Gate
  inputs: string[]
  worktree: string
  signal?: AbortSignal
}

async function setupKey({ setup, inputs, worktree, signal }: SetupRead) {
  if (inputs.length > 0) {
    try {
      const { digest, bypass } = await proofRead({ ...setup, inputs }, worktree, signal)
      return { key: digest, bypass }
    } catch (error) {
      signal?.throwIfAborted()
      return { failure: unkeyableInputs(error, `Preparation '${setup.name}': `) }
    }
  }
  const environment = await proofEnvironment(worktree, [setup])
  return { key: sha256Hex(JSON.stringify([setup, environment])), bypass: environment.bypass }
}

async function runSetupCommands(
  setupCommands: readonly Gate[],
  worktree: string,
  log: (message: string) => void,
  options: SetupOptions,
): Promise<{
  readonly failure?: GateResult
  readonly evidence: readonly string[]
  readonly snapshot?: string
}> {
  const { signal, reporter } = options
  const { prepared } = options.preparation
  const evidence: string[] = []
  // Later setup must preserve the inputs on which earlier steps passed.
  const inputs: string[] = []
  let snapshot: string | undefined
  if (options.readOnly) {
    ;({ snapshot } = options)
  }
  const failure = await findSequentially(
    setupCommands,
    async (setup): Promise<GateResult | undefined> => {
      inputs.push(...(setup.inputs ?? []))
      const read = { setup, inputs, worktree, signal }
      const initial = await setupKey(read)
      if (initial.failure) {
        return initial.failure
      }
      const { key, bypass } = initial
      if (!bypass && prepared.has(key)) {
        return
      }
      signal?.throwIfAborted()
      await reporter.announce("setup", setup.name, setup.command)
      const before = await preparationState(worktree, signal, snapshot)
      const execution = await runGate(setup, worktree, log, {
        signal,
        ...commandOptions(reporter, "setup", setup.name, setup.command),
      })
      const after = await preparationState(worktree, signal)
      const problem = await checkSetupResult(
        execution,
        read,
        key,
        preparationViolation(before, after),
      )
      if (problem) {
        return problem
      }
      if (options.readOnly) {
        snapshot = after.checkout
      }
      if (!bypass) {
        prepared.add(key)
      }
      evidence.push(execution.result.output)
    },
  )
  return { failure, evidence, snapshot }
}

async function checkSetupResult(
  execution: GateExecution,
  read: SetupRead,
  key: string,
  violation?: string,
): Promise<GateResult | undefined> {
  const { setup, inputs } = read
  if (violation) {
    const message = `Preparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
    return failedExecution(execution, message).result
  }
  if (!execution.result.passed) {
    return execution.result
  }
  const current = await setupKey(read)
  if (current.failure) {
    return current.failure
  }
  if (current.key !== key) {
    let changed = "the verification environment"
    if (inputs.length > 0) {
      changed = "declared inputs or the verification environment"
    }
    return failedExecution(
      execution,
      `Preparation '${setup.name}' changed ${changed}. Run it again.`,
    ).result
  }
}

export { runSetupCommands }
