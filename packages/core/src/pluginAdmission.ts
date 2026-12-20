/** Admission of one background factory run and the read-only load of its plan and settings. */
import {
  abortBackgroundRun,
  backgroundRunKey,
  trackBackgroundRun,
  UNLOAD_REASON,
} from "./backgroundRun.ts"
import { LockHeldError } from "./checkpointLock.ts"
import { loadFactoryConfig } from "./config.ts"
import { supersededSnapshotNotice } from "./deployedSnapshot.ts"
import { asRefusal, errorCode, errorMessage, plainFailureCause } from "./errorMessage.ts"
import { type FactoryStart, startFactory } from "./factory.ts"
import { busyRefusal, INTERRUPTED_BEFORE_START } from "./factoryAdmission.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { journalFailure } from "./journal.ts"
import { loadPlan } from "./plan.ts"
import { planRecordRelPath, requirePublishedPlan } from "./planPaths.ts"
import type {
  CancelCause,
  RunDependencies,
  RunEnding,
  RunSupervision,
  ToolExecution,
} from "./pluginContract.ts"
import type { ImplementationStart } from "./pluginImplementTool.ts"
import type { PluginLifetime } from "./pluginLifetime.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { notifier } from "./sessionActivity.ts"
import { currentPlanSelected } from "./sourceFilter.ts"
import type { FactoryConfig, Plan, PlanFilter } from "./types.ts"

/** The canonical directory and checkout selected by a command's read-only precheck. */
interface RunTargetIdentity {
  readonly root: string
  readonly directory: string
}

/**
 * Bind the validated plan and settings to the invoking repository and
 * conversation. Role turns carry no delivery mode: each prompts its own fresh
 * role session.
 * @throws {Error} A `refused:` error for every {@link loadRunTarget} failure.
 */
async function runDependencies(
  context: Pick<
    RunDependencies,
    "api" | "log" | "root" | "invokingSessionID" | "toolCalling" | "onTaskStage" | "unattended"
  >,
  planArg: string,
  admissionConfig?: FactoryConfig,
  expected?: RunTargetIdentity,
): Promise<RunDependencies> {
  const { root } = context
  const { plan, config } = await loadRunTarget(root, planArg, admissionConfig, expected)
  return { ...context, plan, config }
}

/** Result of {@link admitBackgroundRun}; a started or cancelled-but-admitted run is already tracked. */
type Admission =
  | FactoryStart
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled"; cause: CancelCause; outcome?: Promise<string> }

/**
 * Admit one background factory run under the plugin lifetime. Until the factory
 * returns, a plugin unload or the optional caller signal aborts the run's own
 * controller, cancelling preflight witnesses, catalog lookups and an unadmitted
 * start; afterwards only the plan's kill-switch marker (dashboard, /makina-stop,
 * /makina-stop-plan) or a plugin unload through the run registry can abort it,
 * so a later caller interruption never touches an admitted run. A run
 * admitted while unloading is tracked and aborted at once with a resume marker,
 * so its lock releases through the factory's own settlement and drain awaits it.
 */
interface AdmitBackgroundRunOptions
  extends Pick<RunSupervision, "auto" | "repairBudget">,
    Pick<ToolExecution, "checkCallerStop"> {
  lifetime: PluginLifetime
  modelExists: ReadinessModelLookup
  dependencies: RunDependencies
  caller?: AbortSignal
  priorAttempts?: number
  allowSelfRepair?: boolean
}

function admissionAbortError(next: CancelCause): Error {
  if (next === "unload") {
    return new Error(UNLOAD_REASON)
  }
  return new Error(INTERRUPTED_BEFORE_START)
}

function bindAbort(signal: AbortSignal | undefined, listener: () => void): void {
  if (signal?.aborted) {
    listener()
  } else {
    signal?.addEventListener("abort", listener, { once: true })
  }
}

async function runAdmissionAttempt(options: AdmitBackgroundRunOptions): Promise<Admission> {
  const { lifetime, modelExists, dependencies, caller, priorAttempts, auto, allowSelfRepair } =
    options
  const key = backgroundRunKey(dependencies.root, dependencies.plan.slug)
  const controller = new AbortController()
  let cause: CancelCause | undefined
  const cancel = (next: CancelCause) => (): void => {
    cause ??= next
    controller.abort(admissionAbortError(next))
  }
  const onUnload = cancel("unload")
  const onInterrupt = cancel("interrupted")
  let start: FactoryStart
  try {
    bindAbort(lifetime.signal, onUnload)
    bindAbort(caller, onInterrupt)
    if (cause) {
      return { kind: "cancelled", cause }
    }
    start = await startFactory(
      { ...dependencies, signal: controller.signal, modelExists },
      { allowSelfRepair, checkCallerStop: options.checkCallerStop },
    )
  } catch (error) {
    if (cause) {
      return { kind: "cancelled", cause }
    }
    if (error instanceof LockHeldError) {
      return busyRefusal(asRefusal(errorMessage(error)))
    }
    journalFailure("run admission", error)
    return { kind: "failed", error }
  } finally {
    lifetime.signal.removeEventListener("abort", onUnload)
    caller?.removeEventListener("abort", onInterrupt)
  }
  if (start.kind === "refused") {
    if (cause) {
      return { kind: "cancelled", cause }
    }
    return start
  }
  trackBackgroundRun(keyDetails(dependencies), controller, start.outcome, {
    owner: lifetime,
    priorAttempts,
    auto,
    repairBudget: options.repairBudget,
  })
  if (lifetime.signal.aborted) {
    abortBackgroundRun(key)
  } else {
    await announceSupersededSnapshot(dependencies, lifetime.signal)
  }
  if (cause) {
    return { kind: "cancelled", cause, outcome: start.outcome }
  }
  return start
}

function admitBackgroundRun(options: AdmitBackgroundRunOptions): Promise<Admission> {
  return options.lifetime.hold(runAdmissionAttempt(options))
}

function keyDetails(dependencies: RunDependencies): { root: string; slug: string } {
  return { root: dependencies.root, slug: dependencies.plan.slug }
}

/**
 * Tell the conversation and the log, once per admitted run, that this session runs a makina
 * snapshot a later deploy replaced. A notice that cannot be delivered or read is logged and never
 * fails the run it describes.
 */
async function announceSupersededSnapshot(
  dependencies: Pick<RunDependencies, "api" | "invokingSessionID" | "log">,
  signal?: AbortSignal,
): Promise<void> {
  const { api, invokingSessionID, log } = dependencies
  try {
    const notice = await supersededSnapshotNotice()
    if (notice === undefined || signal?.aborted) {
      return
    }
    log(notice)
    await notifier(api, invokingSessionID, undefined, signal).progress(notice)
  } catch (error) {
    log(`could not announce a superseded makina snapshot: ${errorMessage(error)}`)
  }
}

/** A filesystem failure before admission leaves a mode's attempt available. */
class PlanReadError extends Error {}

/** The settlement of a start that never admitted a run: nothing landed. */
const SETTLED_WITHOUT_RUN: Promise<RunEnding> = Promise.resolve("unfinished")

/** A mode's stale title selection admits nothing and leaves its attempt available. */
async function selectionChangeStart(
  root: string,
  slug: string,
  filter: PlanFilter | undefined,
): Promise<ImplementationStart | undefined> {
  try {
    if (await currentPlanSelected(root, slug, filter)) {
      return undefined
    }
  } catch (error) {
    throw new PlanReadError(errorMessage(error), { cause: error })
  }
  return {
    selectionChanged: true,
    result: { content: `the plan ${slug} is no longer selected` },
    settled: SETTLED_WITHOUT_RUN,
  }
}

/**
 * Load the approved plan and local factory settings for a fresh or resumed run;
 * the `/makina-implement` command runs the same read-only load as its pre-check.
 * The config is parsed before the plan so a run with both invalid reports the
 * config error first, publication is checked before the plan is parsed, and
 * the plan's path is checkout-relative rather than the raw argument, so a
 * resumed run matches its saved checkpoint exactly.
 * @throws {Error} A `refused:` error for every load failure (a missing or
 *   unpublished plan directory, invalid settings, an unloadable plan), before
 *   any lock, branch or model spend, so every caller labels it a refusal.
 */
async function loadRunTarget(
  root: string,
  planArg: string,
  admissionConfig?: FactoryConfig,
  expected?: RunTargetIdentity,
): Promise<{ plan: Plan; config: FactoryConfig }> {
  try {
    const directory = await resolvePlanDir(root, planArg)
    if (expected && (expected.root !== root || expected.directory !== directory)) {
      throw new Error(
        `the plan target '${planArg}' changed since it was checked; run the command again`,
      )
    }
    const config = admissionConfig ?? (await loadFactoryConfig(root))
    await requirePublishedPlan(root, directory, "implementation")
    const plan = await loadPlan(directory, (path, error) => {
      const code = errorCode(error)
      if (code !== "EISDIR" && code !== "ENOTDIR") {
        throw new PlanReadError(`could not read ${path} (${plainFailureCause(error)})`, {
          cause: error,
        })
      }
    })
    plan.relPath = await planRecordRelPath(root, plan)
    return { plan, config }
  } catch (error) {
    throw new Error(asRefusal(errorMessage(error)), { cause: error })
  }
}

export type { RunTargetIdentity }
export {
  admitBackgroundRun,
  loadRunTarget,
  PlanReadError,
  runDependencies,
  SETTLED_WITHOUT_RUN,
  selectionChangeStart,
}
