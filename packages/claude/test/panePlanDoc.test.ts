/**
 * The engine's answer to a request for a page of a plan's documents: read through the dashboard's own
 * load, paged across the reply bound under one digest, and served for a plan staged on a planning branch.
 */

import { describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { END_CUT_MARK } from "@makina/core/excerpt.ts"
import { gitOk } from "@makina/core/git.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { PLAN_ARCHITECTURE_DOCUMENT, PLAN_SCOPE_DOCUMENT } from "@makina/core/planPaths.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { MAX_PLAN_RECORD_BYTES } from "@makina/core/status.ts"
import { withDashboardState, withoutAccess } from "@makina/core/test/dashboardFixtures.ts"
import {
  initTestRepository,
  RUNS_AS_ROOT,
  scratchDirectories,
} from "@makina/core/test/execution.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import {
  EMPTY_DOCUMENT_TEXT,
  leftOutText,
  NO_DOCUMENTS_TEXT,
  panePlanDocPageReply,
  UNREADABLE_DOCUMENT_TEXT,
} from "../src/panePlanDoc.ts"
import {
  PANE_PLAN_DOC_LINE_CHARACTERS,
  PANE_PLAN_DOC_MAX_LINES,
  PANE_PLAN_DOC_PAGE_CHARACTERS,
  type PanePlanDocLine,
  type PanePlanDocPage,
  panePlanDocRequest,
  parsePanePlanDocPage,
} from "../src/panePlanDocModel.ts"

const scratch = scratchDirectories("makina-pane-plan-doc-")

const PLAN = "0001-widget"

/** Control characters a document can carry. */
const ESCAPE = "\u001b"
const BELL = "\u0007"

/** Lines of the long document of the paging test, the width of the filler each carries and the lines of its short sibling. */
const LONG_DOCUMENT_LINES = 400
const FILLER_WIDTH = 60
const SHORT_DOCUMENT_LINES = 3

/** The path line that heads a document, and the path lines of the paging test's two documents. */
const PATH_LINE = 1
const DOCUMENT_PATHS = 2

/** The lines the paging test checks at the head of the list, and the lines of the unreadable test's head. */
const HEAD_LINES = 3
const UNREADABLE_HEAD_LINES = 4

const LINE_OVERRUN = 50

/** Writes `files` into the published plan `slug` of `root`, each under its relative path. */
async function writePlan(
  root: string,
  slug: string,
  files: Record<string, string>,
  base = join(root, "docs", "plans"),
): Promise<string> {
  const directory = join(base, slug)
  await forEachSequentially(Object.entries(files), async ([path, content]) => {
    await mkdir(join(directory, path, ".."), { recursive: true })
    await writeFile(join(directory, path), content)
  })
  return directory
}

/** One page the engine answered: its encoded text and what it parses to. */
interface ServedPage {
  readonly text: string
  readonly page: PanePlanDocPage
}

/** Every page of the plan's documents, read from the first line on, as the mod would read them. */
function readPages(root: string, plan: string): Promise<ServedPage[]> {
  const pages: ServedPage[] = []
  let start = 0
  return repeatSequentially(async () => {
    const text = await panePlanDocPageReply(panePlanDocRequest({ plan, start }), root)
    const page = parsePanePlanDocPage(text ?? "")
    if (text === undefined || page === undefined) {
      throw new Error("the engine answered no page")
    }
    pages.push({ text, page })
    start += page.lines.length
    if (start >= page.total || page.lines.length === 0) {
      return pages
    }
    return REPEAT
  })
}

/** All the lines of `pages`, in order. */
function linesOf(pages: readonly ServedPage[]): PanePlanDocLine[] {
  return pages.flatMap(({ page }) => [...page.lines])
}

test("a plan with two documents pages across the reply bound, every page naming one digest and fitting one reply", () =>
  withDashboardState(scratch, "paged", async ({ root }) => {
    const filler = "w".repeat(FILLER_WIDTH)
    const long = Array.from(
      { length: LONG_DOCUMENT_LINES },
      (_, index) => `line ${index} ${filler}`,
    )
    await writePlan(root, PLAN, {
      "PLAN.md": `${long.join("\n")}\n`,
      "ARCHITECTURE.md": "# Architecture\n\nNone.\n",
    })
    const pages = await readPages(root, PLAN)
    expect(pages.length).toBeGreaterThan(2)
    expect(new Set(pages.map(({ page }) => page.digest)).size).toBe(1)
    for (const { text, page } of pages) {
      expect(text.length).toBeLessThanOrEqual(PANE_PLAN_DOC_PAGE_CHARACTERS)
      expect(page.total).toBe(DOCUMENT_PATHS + LONG_DOCUMENT_LINES + SHORT_DOCUMENT_LINES)
    }
    const lines = linesOf(pages)
    expect(lines).toHaveLength(pages[0]?.page.total ?? -1)
    expect(lines.slice(0, HEAD_LINES)).toEqual([
      { kind: "file", text: "PLAN.md" },
      { kind: "text", text: `line 0 ${filler}` },
      { kind: "text", text: `line 1 ${filler}` },
    ])
    const architecture = lines.findIndex((line) => line.text === "ARCHITECTURE.md")
    expect(lines[architecture]?.kind).toBe("file")
    expect(lines.slice(architecture + 1)).toEqual([
      { kind: "text", text: "# Architecture" },
      { kind: "text", text: "" },
      { kind: "text", text: "None." },
    ])
  }))

test("the digest changes when a document changes, and not when nothing does", () =>
  withDashboardState(scratch, "digest", async ({ root }) => {
    await writePlan(root, PLAN, { "PLAN.md": "# One\n" })
    const request = panePlanDocRequest({ plan: PLAN, start: 0 })
    const first = parsePanePlanDocPage((await panePlanDocPageReply(request, root)) ?? "")
    const again = parsePanePlanDocPage((await panePlanDocPageReply(request, root)) ?? "")
    expect(again?.digest).toBe(first?.digest ?? "missing")
    await writePlan(root, PLAN, { "PLAN.md": "# Two\n" })
    const changed = parsePanePlanDocPage((await panePlanDocPageReply(request, root)) ?? "")
    expect(changed?.digest).not.toBe(first?.digest ?? "missing")
    expect(changed?.total).toBe(first?.total ?? -1)
  }))

test("an empty file gives a note, a document's line breaks are not doubled, and a plan with no document says so", () =>
  withDashboardState(scratch, "empty", async ({ root }) => {
    await writePlan(root, PLAN, { "PLAN.md": "", "STATUS.md": "a\r\nb\r\n\r\nc" })
    await mkdir(join(root, "docs", "plans", "0002-bare"), { recursive: true })
    expect(linesOf(await readPages(root, PLAN))).toEqual([
      { kind: "file", text: "PLAN.md" },
      { kind: "note", text: EMPTY_DOCUMENT_TEXT },
      { kind: "file", text: "STATUS.md" },
      { kind: "text", text: "a" },
      { kind: "text", text: "b" },
      { kind: "text", text: "" },
      { kind: "text", text: "c" },
    ])
    expect(linesOf(await readPages(root, "0002-bare"))).toEqual([
      { kind: "note", text: NO_DOCUMENTS_TEXT },
    ])
  }))

describe.skipIf(RUNS_AS_ROOT)("a document that cannot be read", () => {
  test("gives a note naming the cause instead of reading as empty, and the plan's read failure ends the list", () =>
    withDashboardState(scratch, "unreadable", async ({ root }) => {
      const directory = await writePlan(root, PLAN, {
        "PLAN.md": "# Plan\n",
        "STATUS.md": "secret",
      })
      await withoutAccess([join(directory, "STATUS.md")], async () => {
        const lines = linesOf(await readPages(root, PLAN))
        expect(lines.slice(0, UNREADABLE_HEAD_LINES)).toEqual([
          { kind: "file", text: "PLAN.md" },
          { kind: "text", text: "# Plan" },
          { kind: "file", text: "STATUS.md" },
          { kind: "note", text: `${UNREADABLE_DOCUMENT_TEXT}: permission was denied` },
        ])
        expect(lines.at(-1)).toEqual({
          kind: "note",
          text: "could not read the plan files (permission denied)",
        })
        expect(JSON.stringify(lines)).not.toContain("secret")
      })
    }))
})

test("a plan staged on a planning branch is served from its branch's checkout", () =>
  withDashboardState(scratch, "staged", async ({ root }) => {
    await writePlan(root, "0001-inherited", { "PLAN.md": "# Inherited\n" })
    await initTestRepository(root)
    await gitOk(root, ["add", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "test: seed plan"])
    const batch = await createPlanningBranch(root, "doc", "main", [
      { slug: "new-plan", objective: "Be read before approval", dependsOn: [] },
    ])
    const slug = batch.plans[0]?.slug ?? ""
    await writePlan(
      root,
      slug,
      { "PLAN.md": "# Pending scope\n" },
      join(batch.directory, "docs", "plans"),
    )
    expect(linesOf(await readPages(root, slug))).toEqual([
      { kind: "file", text: "PLAN.md" },
      { kind: "text", text: "# Pending scope" },
    ])
  }))

test("a plan the dashboard does not list answers a page with no lines, naming the digest of none", () =>
  withDashboardState(scratch, "unlisted", async ({ root }) => {
    await writePlan(root, PLAN, { "PLAN.md": "# Plan\n" })
    const text = await panePlanDocPageReply(
      panePlanDocRequest({ plan: "0009-gone", start: 0 }),
      root,
    )
    expect(parsePanePlanDocPage(text ?? "")).toEqual({
      digest: sha256Hex(JSON.stringify([])),
      total: 0,
      start: 0,
      lines: [],
    })
  }))

test("a line is read from its start and cut at its bound, printable and whole", () =>
  withDashboardState(scratch, "cut", async ({ root }) => {
    const overlong = "é".repeat(PANE_PLAN_DOC_LINE_CHARACTERS + LINE_OVERRUN)
    await writePlan(root, PLAN, {
      "PLAN.md": [overlong, `${ESCAPE}[31mred${BELL}`, '"half" \ud800 pair'].join("\n"),
    })
    const [, cut, red, half] = linesOf(await readPages(root, PLAN)).map((line) => line.text)
    expect(cut?.length).toBeLessThanOrEqual(PANE_PLAN_DOC_LINE_CHARACTERS)
    expect(cut?.startsWith("ééé")).toBe(true)
    expect(cut?.endsWith(END_CUT_MARK)).toBe(true)
    expect(red).toBe(" [31mred ")
    expect(half).toBe('"half" \ufffd pair')
  }))

test("a plan of more lines than the bound serves the bound and a last note saying how many were left out", () =>
  withDashboardState(scratch, "bound", async ({ root }) => {
    const lines = Array.from(
      { length: PANE_PLAN_DOC_MAX_LINES - PATH_LINE },
      (_, index) => `${index}`,
    )
    const extra = PATH_LINE + MAX_PLAN_RECORD_BYTES
    await writePlan(root, PLAN, {
      [PLAN_SCOPE_DOCUMENT]: lines.join("\n"),
      [PLAN_ARCHITECTURE_DOCUMENT]: "\n".repeat(MAX_PLAN_RECORD_BYTES),
    })
    const served = linesOf(await readPages(root, PLAN))
    expect(served).toHaveLength(PANE_PLAN_DOC_MAX_LINES + 1)
    expect(served.at(-1)).toEqual({ kind: "note", text: leftOutText(extra) })
    expect(served.at(-2)).toEqual({ kind: "text", text: String(lines.length - 1) })
    expect(leftOutText(extra)).toContain("the files are in the plan's folder")
  }))

test("a request that is not this module's is not answered, so the dispatcher's refusal stands", () =>
  withDashboardState(scratch, "refused", async ({ root }) => {
    const requests = ["--pane-plan ../x 0", "--pane-plan 0001-widget", "--pane-plan 0001-widget 01"]
    await forEachSequentially(requests, async (args) => {
      expect(await panePlanDocPageReply(args, root)).toBeUndefined()
      expect(
        await runHostCommand(
          { projectDir: root, sessionId: "pane-plan-doc" },
          MOD_REQUEST_COMMAND_NAME,
          args,
        ),
      ).toMatchObject({ ok: false, reason: "invalid-arguments" })
    })
  }))

test("adding a task packet invalidates the cached plan document pages even for start 0", () =>
  withDashboardState(scratch, "tasks-cache", async ({ root }) => {
    await writePlan(root, PLAN, { "PLAN.md": "hello\n" })
    const request0 = panePlanDocRequest({ plan: PLAN, start: 0 })
    const initial = parsePanePlanDocPage((await panePlanDocPageReply(request0, root)) ?? "")
    const cached = parsePanePlanDocPage((await panePlanDocPageReply(request0, root)) ?? "")
    expect(initial).toBeDefined()
    expect(cached?.digest).toBe(initial?.digest)

    const tasksDir = await writePlan(root, PLAN, { "tasks/01-task.md": "task content\n" })
    const invalidated = parsePanePlanDocPage((await panePlanDocPageReply(request0, root)) ?? "")
    expect(invalidated).toBeDefined()
    expect(invalidated?.digest).not.toBe(initial?.digest)
    expect(invalidated?.lines.map((line) => line.text)).toContain("tasks/01-task.md")

    await writeFile(join(tasksDir, "tasks", "02-task.md"), "second task\n")
    const second = parsePanePlanDocPage((await panePlanDocPageReply(request0, root)) ?? "")
    expect(second?.digest).not.toBe(invalidated?.digest)
    expect(second?.lines.map((line) => line.text)).toContain("tasks/02-task.md")
  }))
