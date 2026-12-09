/**
 * A task's full log on the Claude Code dashboard pane's wire: the request and the page's exact forms,
 * the bounds a page keeps, the engine's answer read from a real checkout, and the mod's paged read of
 * a whole log, which holds each log under its digest and refuses one that changed while it was read.
 */

import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { excerpt, printableLines } from "@makina/core/excerpt.ts"
import type { TaskLogKind } from "@makina/core/taskLog.ts"
import { taskLogPath } from "@makina/core/taskLogFile.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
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
  PANE_LOG_PAGE_CHARACTERS,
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

/** Control characters and a lone surrogate gate output can carry. */
const ESCAPE = "\u001b"
const BELL = "\u0007"
const LONE_SURROGATE = "\ud800"

/** A digest of the lines, as the engine computes it. */
function digestOf(lines: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex")
}

/** Writes a task log file holding `texts` as its output lines. */
async function writeLogTexts(root: string, texts: readonly string[]): Promise<void> {
  const lines = texts.map((text, index) => ({ kind: "output", text, at: index }))
  const path = taskLogPath(root, PLAN, TASK)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ task: TASK, lines }))
}

/** Writes a task log file with `count` lines of {@link LONG_LINE}, each numbered. */
function writeLog(root: string, count: number): Promise<void> {
  return writeLogTexts(
    root,
    Array.from({ length: count }, (_, index) => `${index} ${LONG_LINE}`),
  )
}

/** The request outcome a page answer makes, served from the checkout `root` through the command reply and its cut. */
function engineRequest(root: string) {
  return async (args: string) => {
    const result = await runHostCommand(
      { projectDir: root, sessionId: "pane-task-log" },
      MOD_REQUEST_COMMAND_NAME,
      args,
    )
    if (result.ok) {
      return result
    }
    return { ok: false, text: result.message }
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

test("a request names its plan by a plan slug, never a path", () => {
  for (const plan of ["..", "a/b", "../0001-add-widget", "0001-Add"]) {
    expect(parsePaneLogRequest(`--pane-log ${plan} ${TASK} 0`)).toBeUndefined()
  }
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

test("every page the engine serves fits a page's bound under one command reply, a line of the largest size included", async () => {
  await withStateHome("pane-task-log-largest-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    const largest = '"'.repeat(PANE_LOG_LINE_CHARACTERS * 2)
    await writeLogTexts(root, [largest, largest, largest])
    const pages = await Promise.all(
      [0, 1, 2].map((start) =>
        paneLogPageReply(paneLogRequest({ plan: PLAN, task: TASK, start }), root),
      ),
    )
    for (const [start, text] of pages.entries()) {
      expect(text?.length).toBeLessThanOrEqual(PANE_LOG_PAGE_CHARACTERS)
      expect(parsePaneLogPage(text ?? "")?.lines[0]).toEqual({ kind: "output", text: largest })
      expect(parsePaneLogPage(text ?? "")?.start).toBe(start)
    }
  })
})

test("a page the command reply cut is refused, never read as a page with fewer lines", () => {
  const lines = Array.from({ length: LINE_COUNT }, (_, index) => ({
    kind: "output" as const,
    text: `${index} ${LONG_LINE}`,
  }))
  const page = encodePaneLogPage({ digest: digestOf(lines), total: LINE_COUNT, start: 0, lines })
  expect(parsePaneLogPage(excerpt(printableLines(page), MAX_COMMAND_TEXT_CHARS))).toBeUndefined()
})

test("a page whose lines run past the log's total is refused", () => {
  const lines = [
    { kind: "output" as const, text: "a" },
    { kind: "output" as const, text: "b" },
  ]
  const page = { digest: digestOf(lines), total: 3, start: 1, lines }
  expect(parsePaneLogPage(encodePaneLogPage(page))).toEqual(page)
  expect(parsePaneLogPage(encodePaneLogPage({ ...page, start: 2 }))).toBeUndefined()
})

test("the engine serves each log line printable and well formed, and a page with a line that is not is refused", async () => {
  await withStateHome("pane-task-log-printable-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await writeLogTexts(root, [
      `${ESCAPE}[31mFAIL${ESCAPE}[0m${BELL} x`,
      "50%\r100%",
      `half ${LONE_SURROGATE} pair`,
    ])
    const answer = await paneLogPageReply(
      paneLogRequest({ plan: PLAN, task: TASK, start: 0 }),
      root,
    )
    const texts = parsePaneLogPage(answer ?? "")?.lines.map((line) => line.text)
    expect(texts).toEqual([" [31mFAIL [0m  x", "50% 100%", "half \ufffd pair"])
    for (const text of [`${ESCAPE}[31m`, BELL, "a\rb", LONE_SURROGATE, "a\u2028b"]) {
      const lines = [{ kind: "output" as const, text }]
      const page = { digest: digestOf(lines), total: 1, start: 0, lines }
      expect(parsePaneLogPage(encodePaneLogPage(page))).toBeUndefined()
    }
  })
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

test("the mod reads a whole log page by page through the command reply, holds exactly the file's lines under its digest, and reads nothing again while it is unchanged", async () => {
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
    expect(read).toMatchObject({ lines: await loadLines(root) })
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

test("of two overlapping reads of an open log, the one started later is held, whichever ends last", async () => {
  await withStateHome("pane-task-log-overlap-", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await writeLogTexts(root, ["old"])
    const served = engineRequest(root)
    const { promise: olderServed, resolve: markServed } = Promise.withResolvers<void>()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const held = async (args: string) => {
      const outcome = await served(args)
      markServed()
      await gate
      return outcome
    }
    const ref = { plan: PLAN, task: TASK }
    openTaskDetail(ref)
    const older = readOpenTaskLogs(held)
    await within(olderServed, "the older read's page")
    await writeLogTexts(root, ["new"])
    await readOpenTaskLogs(served)
    release()
    await within(older, "the older read")
    expect(paneLogState().logs.get(paneTaskKey(ref))).toMatchObject({
      lines: [{ kind: "output", text: "new" }],
    })
    closeTaskDetail(paneTaskKey(ref))
  })
})
