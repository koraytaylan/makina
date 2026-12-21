/**
 * The mechanism by which work outside a run puts itself on the Now view: it shows from its start,
 * keeps what it ended in until the same work starts again, reads as interrupted once its process
 * died, and is stopped by its name from any process.
 */
import { expect, test } from "bun:test"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowBlock } from "../src/nowViewTypes.ts"
import { startOperation } from "../src/operation.ts"
import { readOperations } from "../src/operationRecords.ts"
import { stopNamedOperations } from "../src/operationStop.ts"
import { saveWorkCard } from "../src/workCards.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pollUntil } from "./timing.ts"
import { endedProcessId } from "./workCardFixture.ts"

const scratch = scratchDirectories("makina-operation-")
const POLLS = 300
const POLL_MS = 10
const WORK = { name: "Planning", running: "Planning", title: "Integer math", note: "Writing." }

async function repository(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  return root
}

/** The view's blocks once their headlines are `headlines`, else the blocks it last showed. */
async function blocksWhen(root: string, ...headlines: string[]): Promise<readonly NowBlock[]> {
  let blocks: readonly NowBlock[] = []
  await pollUntil(
    async () => {
      ;({ blocks } = await loadNowView(root, { work: undefined }))
      return blocks.map((block) => block.headline).join("|") === headlines.join("|")
    },
    { attempts: POLLS, intervalMs: POLL_MS },
  )
  return blocks
}

test("an operation is on the view while it works, and leaves nothing once it did its work", async () => {
  const root = await repository()
  const operation = await startOperation(root, { ...WORK, stoppable: false })
  operation.doing({ note: "Writing the second plan." })
  operation.agent({ id: "a1", kind: "role", role: "architect", state: "running", at: Date.now() })
  await pollUntil(async () => (await readOperations(root))[0]?.operation.agents !== undefined, {
    attempts: POLLS,
    intervalMs: POLL_MS,
  })
  const [block] = await blocksWhen(root, "Planning")
  expect(block).toMatchObject({
    state: "working",
    sentence: "Writing the second plan.",
    subject: { title: "Integer math" },
    actions: [],
  })
  expect(block?.sections[0]).toMatchObject({ cards: [{ agents: [{ name: "architect" }] }] })
  await operation.settle()
  expect(await blocksWhen(root)).toEqual([])
})

test("an outcome stays until the same work starts again, with the command it offers", async () => {
  const root = await repository()
  const first = await startOperation(root, { ...WORK, request: "math" })
  await first.settle({
    state: "failed",
    cause: "the budget is spent",
    retry: { kind: "repair", label: "repair again", target: "math" },
  })
  const [failed] = await blocksWhen(root, "Planning failed")
  expect(failed).toMatchObject({ state: "needs you", sentence: "the budget is spent" })
  expect(failed?.sections[0]).toMatchObject({
    cards: [{ actions: [{ kind: "repair", target: "math" }] }],
  })
  await startOperation(root, { ...WORK, request: "math" })
  expect((await blocksWhen(root, "Planning")).map((block) => block.state)).toEqual(["working"])
})

test("an operation whose process died reads as interrupted", async () => {
  const root = await repository()
  await (await startOperation(root, { ...WORK, stoppable: false })).settle()
  const operation = await startOperation(root, { ...WORK, stoppable: false })
  await pollUntil(async () => (await readOperations(root)).length === 1, {
    attempts: POLLS,
    intervalMs: POLL_MS,
  })
  const [card] = await readOperations(root)
  const { stale: _, ...written } = card as NonNullable<typeof card>
  await saveWorkCard(root, { ...written, writer: { pid: await endedProcessId(), startedAt: 1 } })
  const [block] = await blocksWhen(root, "Planning interrupted")
  expect(block?.state).toBe("needs you")
  await operation.settle()
})

test("a stop by its name aborts the operation, which shows Stopping until it ends", async () => {
  const root = await repository()
  const operation = await startOperation(root, WORK)
  const [block] = await blocksWhen(root, "Planning")
  const target = block?.actions[0]?.target ?? ""
  expect(target).toBe(operation.ref)
  expect(await stopNamedOperations(root, target)).toEqual([`planning ${operation.ref}`])
  expect(await operation.checkStop()).toBe(true)
  expect((await blocksWhen(root, "Stopping"))[0]?.actions).toEqual([])
  await operation.settle()
  expect(await stopNamedOperations(root, target)).toEqual([])
})
