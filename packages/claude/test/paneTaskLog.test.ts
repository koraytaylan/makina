/**
 * A task's full log on the Claude Code dashboard pane's wire: the request and the page's exact forms,
 * the bounds a page keeps, the engine's answer read from a real checkout, and the mod's paged read of
 * a whole log, which holds each log under its digest and refuses one that changed while it was read.
 */

import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { TaskLogKind } from "@makina/core/taskLog.ts"
import { taskLogPath } from "@makina/core/taskLogFile.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import {
  closeTaskDetail,
  openTaskDetail,
  PANE_LOG_CHANGED_TEXT,
  paneLogState,
  paneTaskKey,
  readOpenTaskLogs,
  selectPaneTab,
} from "../src/modPaneLog.ts"
import { PANE_OVERVIEW_TAB } from "../src/paneDetailView.tsx"
import type { PaneLogLine } from "../src/paneLog.ts"
import { paneLogPageReply } from "../src/paneTaskLog.ts"
import {
  encodePaneLogPage,
  PANE_LOG_LINE_CHARACTERS,
  PANE_LOG_PAGE_BYTES,
  pageLines,
  paneLogRequest,
  parsePaneLogPage,
  parsePaneLogRequest,
} from "../src/paneTaskLogModel.ts"

const scratch = scratchDirectories("makina-pane-task-log-")

const PLAN = "0001-add-widget"

const TASK = "widget"

/** Long enough that a page cannot hold every line of the fixture log. */
const LONG_LINE = "x".repeat(PANE_LOG_LINE_CHARACTERS)

const LINE_COUNT = 120

/** A digest of the lines, as the engine computes it. */
function digestOf(lines: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex")
}

/** Writes a task log file with `count` lines of {@link LONG_LINE}, each numbered. */
async function writeLog(root: string, count: number): Promise<void> {
  const lines = Array.from({ length: count }, (_, index) => ({
    kind: "output",
    text: `${index} ${LONG_LINE}`,
    at: index,
  }))
  const path = taskLogPath(root, PLAN, TASK)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ task: TASK, lines }))
}

/** The request outcome a page answer makes, served from the checkout `root`. */
function engineRequest(root: string) {
  return async (args: string) => {
    const text = await paneLogPageReply(args, root)
    return { ok: text !== undefined, text: text ?? "refused" }
  }
}

test("a request has one exact form, and a page names its line index as a whole number", () => {
  const request = { plan: PLAN, task: TASK, start: 40 }
  expect(parsePaneLogRequest(paneLogRequest(request))).toEqual(request)
  expect(parsePaneLogRequest(`--pane-log ${PLAN} ${TASK} -1`)).toBeUndefined()
  expect(parsePaneLogRequest(`--pane-log ${PLAN} ${TASK} 01`)).toBeUndefined()
  expect(parsePaneLogRequest(`--pane-log ${PLAN} ${TASK}`)).toBeUndefined()
  expect(parsePaneLogRequest(`--pane-plans ${PLAN} ${TASK} 0`)).toBeUndefined()
})

test("a page parses back to what was encoded, and a page with a line refused is refused whole", () => {
  const digest = digestOf([])
  const page = { digest, total: 1, start: 0, lines: [{ kind: "stage" as const, text: "develop" }] }
  expect(parsePaneLogPage(encodePaneLogPage(page))).toEqual(page)
  const unknownKind = JSON.stringify({ ...page, lines: [{ kind: "shout", text: "x" }] })
  expect(parsePaneLogPage(unknownKind)).toBeUndefined()
  const badDigest = JSON.stringify({ ...page, digest: "not-a-digest" })
  expect(parsePaneLogPage(badDigest)).toBeUndefined()
  const extraKey = JSON.stringify({ ...page, extra: true })
  expect(parsePaneLogPage(extraKey)).toBeUndefined()
})

test("a page holds lines from its start that fit one reply, and always at least one", () => {
  const lines = Array.from({ length: LINE_COUNT }, (_, index) => ({
    kind: "output" as const,
    text: `${index} ${LONG_LINE}`,
  }))
  const first = pageLines(lines, 0)
  expect(first.length).toBeGreaterThan(0)
  expect(first.length).toBeLessThan(LINE_COUNT)
  expect(first[0]).toEqual(lines[0])
  expect(
    new TextEncoder().encode(
      encodePaneLogPage({ digest: digestOf([]), total: LINE_COUNT, start: 0, lines: first }),
    ).byteLength,
  ).toBeLessThanOrEqual(PANE_LOG_PAGE_BYTES)
  expect(pageLines(lines, LINE_COUNT)).toEqual([])
})

test("the engine answers a page from the log file, naming the whole log's digest and total", async () => {
  await withStateHome("pane-task-log-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await writeLog(root, LINE_COUNT)
    const answer = await paneLogPageReply(
      paneLogRequest({ plan: PLAN, task: TASK, start: 0 }),
      root,
    )
    const page = parsePaneLogPage(answer ?? "")
    expect(page?.total).toBe(LINE_COUNT)
    expect(page?.start).toBe(0)
    expect(page?.digest).toBe(digestOf(await loadLines(root)))
    expect(page?.lines[0]?.text.startsWith("0 ")).toBe(true)
  })
})

/** The lines of the fixture's log, as the page carries them. */
async function loadLines(root: string): Promise<PaneLogLine[]> {
  const text = await Bun.file(taskLogPath(root, PLAN, TASK)).text()
  const { lines } = JSON.parse(text) as { lines: { kind: TaskLogKind; text: string }[] }
  return lines.map(({ kind, text: lineText }) => ({ kind, text: lineText }))
}

test("the mod reads a whole log page by page, holds it under its digest, and reads nothing again while it is unchanged", async () => {
  await withStateHome("pane-task-log-mod-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await writeLog(root, LINE_COUNT)
    const served = engineRequest(root)
    let requests = 0
    const counted = (args: string) => {
      requests += 1
      return served(args)
    }
    openTaskDetail({ plan: PLAN, task: TASK })
    await readOpenTaskLogs(counted)
    const read = paneLogState().logs.get(paneTaskKey({ plan: PLAN, task: TASK }))
    expect(typeof read).toBe("object")
    if (typeof read === "object") {
      expect(read.lines).toEqual(await loadLines(root))
    }
    expect(requests).toBeGreaterThan(1)
    const before = requests
    await readOpenTaskLogs(counted)
    expect(requests - before).toBe(1)
    closeTaskDetail(paneTaskKey({ plan: PLAN, task: TASK }))
  })
})

test("a log that changes between its pages is not drawn half old and half new, and the next refresh reads it again", async () => {
  await withStateHome("pane-task-log-changed-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await writeLog(root, LINE_COUNT)
    const served = engineRequest(root)
    let pages = 0
    const changing = async (args: string) => {
      pages += 1
      if (pages === 2) {
        await writeLog(root, LINE_COUNT + 1)
      }
      return served(args)
    }
    const ref = { plan: PLAN, task: TASK }
    openTaskDetail(ref)
    await readOpenTaskLogs(changing)
    expect(paneLogState().logs.get(paneTaskKey(ref))).toBe(PANE_LOG_CHANGED_TEXT)
    closeTaskDetail(paneTaskKey(ref))
  })
})

test("tabs open once per task, focus when reopened, and closing the active one returns to the run tab", () => {
  const ref = { plan: PLAN, task: TASK }
  const key = paneTaskKey(ref)
  openTaskDetail(ref)
  openTaskDetail(ref)
  expect(paneLogState().tabs).toEqual([ref])
  expect(paneLogState().active).toBe(key)
  selectPaneTab(PANE_OVERVIEW_TAB)
  expect(paneLogState().active).toBe(PANE_OVERVIEW_TAB)
  openTaskDetail(ref)
  closeTaskDetail(key)
  expect(paneLogState().tabs).toEqual([])
  expect(paneLogState().active).toBe(PANE_OVERVIEW_TAB)
})
