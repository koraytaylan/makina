/** A stage record file a view cannot read: the read rejects, so the view reports it. */

import { expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import process from "node:process"
import { MAX_STAGE_RECORD_BYTES, readStageRecord, stageRecordPath } from "../src/stageRecord.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-stage-record-read-")

const PLAN = "0001-add-widget"

/** One byte more than a stage record may hold. */
const OVERSIZED_RECORD_BYTES = MAX_STAGE_RECORD_BYTES + 1

test.each([
  {
    name: "a symbolic link to a valid record",
    make: async (path: string) => {
      await writeFile(`${path}.target`, JSON.stringify({ cards: {}, recent: [] }))
      await symlink(`${path}.target`, path)
    },
  },
  {
    name: "an oversized file",
    make: (path: string) => writeFile(path, " ".repeat(OVERSIZED_RECORD_BYTES)),
  },
])(
  "a record file that is $name rejects the read rather than reading as no record",
  async ({ make }) => {
    const root = await scratch()
    const path = stageRecordPath(root, PLAN)
    await mkdir(dirname(path), { recursive: true })
    await make(path)
    await expect(readStageRecord(root, PLAN)).rejects.toThrow(path)
  },
)

test("validates optional writer metadata fail-closed while staying backward-compatible without writer", async () => {
  const root = await scratch()
  const path = stageRecordPath(root, PLAN)
  await mkdir(dirname(path), { recursive: true })
  const validWriter = { pid: process.pid, startedAt: 1234 }
  await writeFile(path, JSON.stringify({ cards: {}, recent: [], writer: validWriter }))
  expect(await readStageRecord(root, PLAN)).toEqual({
    cards: {},
    recent: [],
    writer: validWriter,
  })
  await writeFile(
    path,
    JSON.stringify({ cards: {}, recent: [], writer: { pid: 0, startedAt: 1234 } }),
  )
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
  await writeFile(
    path,
    JSON.stringify({ cards: {}, recent: [], writer: { pid: 1, startedAt: 1, extra: true } }),
  )
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
})
