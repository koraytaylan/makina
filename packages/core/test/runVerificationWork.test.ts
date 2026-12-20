import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { nowView } from "../src/nowView.ts"
import { recordRunWork, withRunTiming } from "../src/runTiming.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { inputs, NOW, only, plan, saved, section, task } from "./nowViewFixture.ts"

const scratch = scratchDirectories("makina-run-verification-")
const WORK = {
  inputMs: 310,
  lookupMs: 27,
  scans: 3,
  scanMs: 1234,
  commands: 2,
  commandMs: 5000,
  waitMs: 2000,
  reused: 1,
}

test("checkpoint saves snapshot the invocation's accumulated verification work and reset on resume", async () => {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const read = () => loadCheckpoint(root, checkpoint.slug)
  const save = () => saveCheckpoint(root, checkpoint)
  await withRunTiming(checkpoint.slug, async () => {
    recordRunWork(WORK)
    await save()
    expect((await read())?.verification).toEqual(WORK)
    recordRunWork(WORK)
    await save()
    expect((await read())?.verification).toEqual({
      scans: 6,
      inputMs: 620,
      lookupMs: 54,
      scanMs: 2468,
      commands: 4,
      commandMs: 10_000,
      waitMs: 4000,
      reused: 2,
    })
  })
  await withRunTiming(checkpoint.slug, async () => {
    await save()
    expect((await read())?.verification).toEqual({
      scans: 0,
      inputMs: 0,
      lookupMs: 0,
      scanMs: 0,
      commands: 0,
      commandMs: 0,
      waitMs: 0,
      reused: 0,
    })
  })
})

test("verification work does not reach another run's checkpoint or replace absent legacy totals", async () => {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  await withRunTiming("0002-other", async () => {
    recordRunWork(WORK)
    await saveCheckpoint(root, checkpoint)
  })
  expect((await loadCheckpoint(root, checkpoint.slug))?.verification).toBeUndefined()
})

test("older checkpoints keep their verification totals without inventing input timings", async () => {
  const root = await scratch()
  const verification = { scans: 1, scanMs: 300, commands: 1, commandMs: 100, waitMs: 0, reused: 0 }
  const checkpoint = baseCheckpoint(root, { phase: "running", verification })
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.verification).toEqual(verification)
})

test.each([
  { ...WORK, inputMs: undefined },
  { ...WORK, lookupMs: undefined },
  { ...WORK, inputMs: -1 },
  { ...WORK, lookupMs: 1.1 },
  { ...WORK, scans: -1 },
  { ...WORK, scanMs: 1.5 },
  { ...WORK, reused: "1" },
  { ...WORK, waaitMs: 0 },
  { scans: 0 },
])("a checkpoint with invalid verification work is refused intact", async (verification) => {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root)
  await saveCheckpoint(root, checkpoint)
  const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
  const raw = JSON.stringify({ ...checkpoint, verification })
  await writeFile(file, raw)
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
  expect(await readFile(file, "utf8")).toBe(raw)
})

test("a live run shows its last saved verification work, while a new admission does not", () => {
  const checkpoint = saved("0001-a", {
    phase: "running",
    verification: {
      scans: 8,
      scanMs: 9000,
      inputMs: 3200,
      lookupMs: 1100,
      commands: 3,
      commandMs: 120_000,
      reused: 5,
      waitMs: 4000,
    },
  })
  const viewFor = (execution: "running" | "starting") =>
    nowView(
      inputs({ plans: [plan("0001-a", { execution, checkpoint, tasks: [task("t1")] })] }),
      NOW,
    )
  const verification = section(only(viewFor("running")), "verification")
  expect(verification?.title).toBe("VERIFICATION AT LAST SAVE")
  expect(
    verification?.kind === "rows" && verification.rows.map((row) => [row.label, row.detail]),
  ).toEqual([
    ["Checkout scans 8 · 9s", "Inputs 3s · lookup 1s"],
    ["Gate commands 3 · 2m 0s", "Reused 5 · slot wait 4s"],
  ])
  expect(section(only(viewFor("starting")), "verification")).toBeUndefined()
  checkpoint.phase = "integrating"
  expect(section(only(viewFor("running")), "verification")).toEqual(verification)
  checkpoint.verification = { scans: 0, scanMs: 0, commands: 0, commandMs: 0, reused: 0, waitMs: 0 }
  expect(section(only(viewFor("running")), "verification")).toBeUndefined()
})
