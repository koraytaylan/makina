/**
 * A planning a host drives, on the Now view: what it does now, how to stop it, and, when it ends
 * without a reviewed batch, why and what to do next.
 */
import { expect, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { noop } from "@makina/core/noop.ts"
import type { NowBlock } from "@makina/core/nowViewTypes.ts"
import { dismissOperation, requestNamedStop } from "@makina/core/operationStop.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { operationMarkers } from "@makina/core/stopTargets.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { saveWorkCard, workCardDirectory } from "@makina/core/workCards.ts"
import { sampleCard } from "../../core/test/workCardFixture.ts"
import {
  BATCH_REPAIR,
  blockWhen,
  dismissRef,
  headed,
  heldDiscovery,
  stopRef,
  unreviewedRows,
} from "./nowViewPlanningFixture.ts"
import { actionsOf, cardsOf, viewWhen } from "./nowViewRepairFixture.ts"
import {
  core,
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  TEST_TIMEOUT_MS,
  width,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

/** More cards than one read of the cards looks at. */
const MORE_CARDS_THAN_A_READ = 70

/** A process id no process has: one that ran and ended. */
function deadPid(): number {
  return Bun.spawnSync(["true"]).pid
}

test(
  "a discovery says what runs, offers its stop, and the stop aborts its roles",
  async () => {
    const { root, api, planner } = await plannerFor()
    const held = heldDiscovery(api)
    const run = plan(planner)
    await held.started()
    const { view, block } = await blockWhen(root, "Planning")
    expect(view.state).toBe("working")
    expect(block.sentence).toBe("The architect reads the repository to split the goal into plans.")
    expect(cardsOf(block)[0]?.agents.map((agent) => agent.state)).toEqual(["running"])
    const markers = await operationMarkers(root, [])
    expect(markers.map((marker) => marker.label)).toEqual([
      expect.stringContaining("planning of Build math"),
    ])
    await requestNamedStop(root, stopRef(block), "chat")
    const outcome = await within(run.settled, "the stopped planning", STEP_WAIT_MS)
    expect(outcome).toMatchObject({ kind: "stopped" })
    held.release()
    expect((await viewWhen(root, (read) => read.blocks.length === 0)).blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "questions waiting in a dialog need the person and do not claim work runs",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }))
    const run = plan(planner, { ask: () => new Promise(noop) })
    const { view, block } = await blockWhen(root, "Waiting for you")
    expect(view.state).toBe("needs you")
    expect(block.sentence).toBe("Answer the planning questions in the dialog.")
    await requestNamedStop(root, stopRef(block), "chat")
    expect(await within(run.settled, "the stopped planning", STEP_WAIT_MS)).toMatchObject({
      kind: "stopped",
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "questions left unanswered stay on screen with them, a way to start again and a dismissal",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }))
    await plan(planner).settled
    const { view, block } = await blockWhen(root, "Planning needs your answers")
    expect(block.state).toBe("needs you")
    expect(block.sentence).toBe("The questions were not answered, so nothing was planned.")
    expect(block.sections.find((section) => section.id === "questions")).toMatchObject({
      rows: [{ label: width.question }],
    })
    expect(actionsOf(view)).toContainEqual(
      expect.objectContaining({ kind: "plan", target: "Build math" }),
    )
    expect(await dismissOperation(root, dismissRef(view))).toBeDefined()
    expect((await viewWhen(root, () => true)).blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a goal the planner declines says why",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(JSON.stringify({ rejected: "Nothing here needs math." }))
    await plan(planner).settled
    const { view, block } = await blockWhen(root, "Planning rejected")
    expect(cardsOf(block)[0]?.cause).toBe("Nothing here needs math.")
    expect(block.sentence).toContain("declined the goal")
    expect(actionsOf(view).map((action) => action.kind)).toContain("dismiss")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning that fails before a branch exists says why and offers to start it again",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push("no json", "still none")
    await plan(planner).settled
    const { view, block } = await blockWhen(root, "Planning failed")
    expect(view.state).toBe("needs you")
    expect(cardsOf(block)[0]?.cause).toBeDefined()
    expect(actionsOf(view)).toContainEqual(
      expect.objectContaining({ kind: "plan", label: "start again", target: "Build math" }),
    )
    // The next planning of the same goal replaces the outcome.
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    const after = await viewWhen(root, (read) => headed(read, "Planning failed") === undefined)
    expect(headed(after, "Planning failed")).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning whose authoring fails needs the person and offers the repair of its batch",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.controls.add("failedPreflight")
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    const { view, block } = await blockWhen(root, "Planning failed")
    expect(view.blocks).toHaveLength(1)
    expect(block.sentence).toBe("The plans are not reviewed yet. Repair them to finish the review.")
    expect(cardsOf(block)[0]?.cause).toContain("Plan feasibility failed")
    expect(cardsOf(block)[0]?.actions).toMatchObject([{ kind: "repair", target: BATCH_REPAIR }])
    expect(unreviewedRows(view)).toEqual([])
    const [record] = await listPlanningRecords(root)
    expect(record?.unresolved).toContain("Plan feasibility failed")
  },
  TEST_TIMEOUT_MS,
)

test(
  "an integration review that never accepts keeps its findings for the repair and says them",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.controls.add("rejectIntegrationAlways")
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    const { block } = await blockWhen(root, "Planning failed")
    expect(cardsOf(block)[0]?.cause).toContain("Clarify the public addition interface.")
    const [record] = await listPlanningRecords(root)
    expect(record?.unresolved).toContain("Clarify the public addition interface.")
  },
  TEST_TIMEOUT_MS,
)

test(
  "authoring and integration say what they do, and a stop then keeps the branch",
  async () => {
    const { root, api, planner } = await plannerFor()
    const gate = Promise.withResolvers<void>()
    api.packetStarted = () => gate.promise
    api.discoveryReplies.push(proposal())
    const run = plan(planner)
    const view = await viewWhen(root, (read) =>
      (read.blocks[0]?.sentence ?? "").startsWith("The architects write"),
    )
    const [block] = view.blocks
    expect(block?.sentence).toBe("The architects write 1 plan.")
    await requestNamedStop(root, stopRef(block as NowBlock), "chat")
    const outcome = await within(run.settled, "the stopped planning", STEP_WAIT_MS)
    gate.resolve()
    expect(outcome).toMatchObject({ kind: "stopped", branch: "plans/math-tools" })
    const after = await viewWhen(root, (read) => read.blocks.length === 0)
    expect(after.blocks).toEqual([])
    expect(await listPlanningRecords(root)).toHaveLength(1)
    expect(unreviewedRows(after)).toMatchObject([
      { actions: [{ kind: "repair", target: BATCH_REPAIR }] },
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a correction after the integration review names its round",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.controls.add("rejectIntegrationOnce")
    api.discoveryReplies.push(proposal())
    const gate = Promise.withResolvers<void>()
    let packets = 0
    api.packetStarted = () => {
      packets += 1
      if (packets === 2) {
        return gate.promise
      }
      return Promise.resolve()
    }
    const run = plan(planner)
    const view = await viewWhen(root, (read) =>
      (read.blocks[0]?.sentence ?? "").includes("integration review"),
    )
    expect(view.blocks[0]?.sentence).toBe(
      "Correcting 1 plan after integration review round 1 of 2.",
    )
    gate.resolve()
    await run.settled
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning whose process ended says it was interrupted, and old cards never crowd a new one out",
  async () => {
    const { root, api, planner } = await plannerFor()
    const dead = deadPid()
    const stale = Array.from({ length: MORE_CARDS_THAN_A_READ }, (_, index) =>
      sampleCard({
        id: `planning:aaa-${String(index).padStart(2, "0")}`,
        kind: "planning",
        writer: { pid: dead, startedAt: 1 },
      }),
    )
    await Promise.all(stale.map((one) => saveWorkCard(root, one)))
    const held = heldDiscovery(api)
    const run = plan(planner)
    await held.started()
    await blockWhen(root, "Planning")
    const directory = await workCardDirectory(root)
    const files = await readdir(directory)
    expect(files.filter((file) => file.includes("aaa-"))).toEqual([])
    const path = join(directory, files[0] ?? "")
    const card = JSON.parse(await readFile(path, "utf8"))
    await writeFile(path, JSON.stringify({ ...card, writer: { pid: dead, startedAt: 1 } }))
    const { view, block } = await blockWhen(root, "Planning interrupted")
    expect(block.state).toBe("needs you")
    expect(block.sentence).toBe("The process doing this ended before it finished.")
    expect(actionsOf(view).map((action) => action.kind)).toEqual(
      expect.arrayContaining(["plan", "dismiss"]),
    )
    held.release()
    await run.settled
  },
  TEST_TIMEOUT_MS,
)

test(
  "unloading the planner leaves a running planning as interrupted",
  async () => {
    const { root, api, planner } = await plannerFor()
    const held = heldDiscovery(api)
    const run = plan(planner)
    await held.started()
    const disposing = planner.dispose()
    held.release()
    await disposing
    await run.settled
    const { block } = await blockWhen(root, "Planning interrupted")
    expect(block.state).toBe("needs you")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a batch left unreviewed stays listed while another planning runs",
  async () => {
    const { root, api, planner } = await plannerFor()
    await createPlanningBranch(root, "older-work", "main", [core])
    const held = heldDiscovery(api)
    const run = plan(planner)
    await held.started()
    const { view } = await blockWhen(root, "Planning")
    expect(unreviewedRows(view)).toMatchObject([
      { note: "not reviewed: it cannot be approved yet", actions: [{ label: "review it" }] },
    ])
    held.release()
    await run.settled
  },
  TEST_TIMEOUT_MS,
)
