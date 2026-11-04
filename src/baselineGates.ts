import { saveCheckpoint } from "./checkpoint.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import type { GateResult } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { shortOid } from "./git.ts"
import { withDisposableScratchCheckout } from "./gitWorktree.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { reviewBaseline } from "./reviewDiff.ts"
import { createKeyedSerializer, type KeyedSerializer } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import type { Gate } from "./types.ts"

/** Bound on remembered base verdicts; the oldest verdict is forgotten first. */
const MAX_BASELINE_VERDICTS = 64

/** Name of the disposable checkout a base verdict runs in. */
const BASELINE_CHECKOUT_NAME = "baseline"

/** One process-wide queue per base verdict, so concurrent tasks never prove the same base twice. */
function baselineQueue(): KeyedSerializer {
  return reloadSafeRegistry<{ queue: KeyedSerializer }>("baseline-gates", () => ({
    queue: createKeyedSerializer(),
  })).queue
}

/**
 * Whether the gate's own command passes on `base` in a disposable checkout, or
 * undefined when that run proves nothing about the command: a timeout, a failed
 * setup or a host-detected violation never establishes a pre-existing failure.
 */
async function baseVerdict(
  context: TaskRunContext,
  gate: Gate,
  base: string,
): Promise<boolean | undefined> {
  const { deps } = context
  const [result] = await withDisposableScratchCheckout(
    deps.root,
    {
      ref: base,
      name: BASELINE_CHECKOUT_NAME,
      onCleanupFailure: logCheckoutCleanup(`task ${context.task.id} base gate`, deps.log),
    },
    (directory) => runGates([gate], directory, deps.log, { signal: deps.taskSignal }),
  )
  if (!result || result.timedOut || result.preparation || result.violation) {
    return undefined
  }
  return result.passed
}

/** Record one base verdict, forgetting the oldest beyond {@link MAX_BASELINE_VERDICTS}. */
function rememberVerdict(context: TaskRunContext, key: string, passed: boolean): void {
  const verdicts = { ...(context.checkpoint.baselineGates ?? {}), [key]: passed }
  const keys = Object.keys(verdicts)
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_BASELINE_VERDICTS))) {
    delete verdicts[stale]
  }
  context.checkpoint.baselineGates = verdicts
}

/**
 * Judge a plan-wide gate that failed in a task checkout against the task's
 * review base: when the same gate also fails on that base, the task did not
 * cause it, so the failure is returned as a passed, `preExisting` result that
 * keeps its evidence and stays required at integration. A gate that passes on
 * the base, or a base run that proves nothing (a timeout, failed setup or
 * host-detected violation), keeps the failure charged to the task. A conclusive
 * base verdict runs once in a disposable checkout and is remembered in the
 * checkpoint, keyed by the base commit and the exact gate.
 */
export async function preExistingFailure(
  context: TaskRunContext,
  gate: Gate,
  failure: GateResult,
): Promise<GateResult | undefined> {
  const { deps, checkpoint, worktree } = context
  const { base } = await reviewBaseline(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: deps.plan.relPath,
  })
  const key = sha256Hex(JSON.stringify([base, gate]))
  const failsOnBase = await baselineQueue().run(key, async () => {
    const known = checkpoint.baselineGates?.[key]
    if (known !== undefined) {
      return !known
    }
    const verdict = await baseVerdict(context, gate, base)
    if (verdict === undefined) {
      return false
    }
    rememberVerdict(context, key, verdict)
    await saveCheckpoint(deps.root, checkpoint)
    return !verdict
  })
  if (!failsOnBase) {
    return undefined
  }
  deps.log(`task ${context.task.id}: gate '${gate.name}' also fails on base ${shortOid(base)}`)
  return {
    passed: true,
    preExisting: true,
    output: `${failure.output}\nPre-existing failure: gate '${gate.name}' also fails on this task's base ${shortOid(base)}, so it is not charged to this task; integration still requires it to pass.`,
  }
}
