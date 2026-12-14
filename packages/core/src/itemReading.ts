import { errorMessage } from "./errorMessage.ts"
import { shortOid } from "./git.ts"
import { gitCommonDir } from "./gitRepository.ts"
import { itemQuotationRefusal, itemReaderFrame, readTasks } from "./itemQuotation.ts"
import { checkedItemReply, checkedItemReplyIssue } from "./itemReadingChecked.ts"
import { readParts } from "./itemReadingParts.ts"
import { itemReaderCorrectionPrompt, itemReaderPrompt } from "./itemReadingPrompts.ts"
import {
  answered,
  type ReadingContext,
  readerReply,
  replacedReader,
  reportReader,
  reservedNames,
} from "./itemReadingReader.ts"
import { recordReading } from "./itemReadingRecord.ts"
import { correctedReply } from "./itemReadingReply.ts"
import type {
  ItemReading,
  ItemReadingOutcome,
  ItemReadingRequest,
  LeftOut,
} from "./itemReadingTypes.ts"
import { assertTrackerDependenciesAcyclic } from "./itemRecordGraph.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { operation, prepareRun, releaseRun, withRepositoryGuard } from "./planningDiscover.ts"
import type { PlanningState } from "./planningState.ts"
import { executionPathVariables } from "./runShell.ts"
import { sessionCheckoutRoot } from "./sessions.ts"

/** Where the readers' checkout is judged, in the scope a cleanup failure is logged under. */
const READING_SCOPE = "item reading"

/** What the readers found, or the reason the item cannot be worked. */
type Reads =
  | { readonly kind: "read"; readonly reading: ItemReading }
  | { readonly kind: "declined"; readonly cause: string; readonly left?: LeftOut[] }

/**
 * Read `request.item` and, when its readers find it workable, write and validate its plan on a
 * planning branch. Settles with how the reading ended and never rejects; a reading that does not
 * end `ready` has left nothing behind.
 */
async function runItemReading(
  state: PlanningState,
  request: ItemReadingRequest,
): Promise<ItemReadingOutcome> {
  const { signal, onPhase } = request
  try {
    const outcome = await readWhole(state, request)
    if (outcome.kind !== "ready") {
      onPhase(undefined)
    }
    return outcome
  } catch (error) {
    onPhase(undefined)
    if (signal.aborted || state.lifetime.signal.aborted) {
      return { kind: "stopped", cause: errorMessage(signal.reason ?? state.lifetime.signal.reason) }
    }
    return { kind: "failed", cause: errorMessage(error) }
  }
}

async function readWhole(
  state: PlanningState,
  request: ItemReadingRequest,
): Promise<ItemReadingOutcome> {
  const { sessionId, item, signal } = request
  const refusal = itemQuotationRefusal(item)
  if (refusal !== undefined) {
    throw new Error(`the item cannot be read: ${refusal}`)
  }
  assertTrackerDependenciesAcyclic(readTasks(item))
  const root = await sessionCheckoutRoot(state.api, sessionId, signal)
  const repositoryKey = await gitCommonDir(root)
  return await withRepositoryGuard(repositoryKey, async () => {
    const run = await prepareRun(state, { sessionId, root, repositoryKey, signal })
    try {
      return await operation(run, signal, () => readAndRecord({ state, request, run }))
    } finally {
      releaseRun(state, sessionId, run)
    }
  })
}

async function readAndRecord(context: ReadingContext): Promise<ItemReadingOutcome> {
  const { state, run } = context
  const { root, baseOid } = run.record
  const reads = await isolatedCheckout(root, baseOid, (directory) => readItem(context, directory), {
    scope: READING_SCOPE,
    onCleanupFailure: logCheckoutCleanup(READING_SCOPE, state.log),
  })
  if (reads.kind === "declined") {
    return reads
  }
  context.request.onPhase({ phase: "recording" })
  return await recordReading(context, reads.reading)
}

async function readItem(context: ReadingContext, directory: string): Promise<Reads> {
  const { request, run } = context
  const { item, onPhase } = request
  onPhase({ phase: "reading-item" })
  const itemContext = { reserved: reservedNames(run) }
  // The login machine is read once for the reading: every reader's toolchains are judged against it.
  const variables = await executionPathVariables()
  const machine = { variables, gates: run.config.gates }
  const turn = {
    title: "Architect: reading the item",
    prompt: itemReaderPrompt({
      frame: itemReaderFrame(item),
      gates: run.config.gates,
      checkout: { commit: shortOid(run.record.baseOid), branch: run.config.baseBranch },
    }),
    correct: (text: string, ask: (prompt: string) => Promise<string>) =>
      correctedReply(text, ask, {
        reader: "item reader",
        issue: (candidate) => checkedItemReplyIssue(candidate, itemContext, machine),
        prompt: itemReaderCorrectionPrompt,
      }),
  }
  reportReader(context, { kind: "item-started", model: run.models.architect })
  const answer = await answered(
    () => readerReply(context, directory, turn),
    (reply) => checkedItemReply(reply, itemContext, machine),
    replacedReader(context, turn.title),
  )
  if (answer.kind === "rejected") {
    reportReader(context, { kind: "item-rejected", reason: answer.reason })
    return {
      kind: "declined",
      cause: `the item reader found the item cannot be worked: ${answer.reason}`,
    }
  }
  const tasks = readTasks(item)
  reportReader(context, { kind: "item-read", tasks: tasks.length })
  onPhase({ phase: "reading-parts", parts: tasks.length })
  const parts = await readParts(context, directory, { answer, tasks, variables })
  if (parts.kind === "declined") {
    return parts
  }
  return {
    kind: "read",
    reading: {
      toolchains: answer.toolchains,
      setup: answer.setup,
      baseline: answer.baseline,
      checks: answer.checks,
      notes: answer.notes,
      tasks: parts.tasks,
      left: parts.left,
    },
  }
}

export { runItemReading }
