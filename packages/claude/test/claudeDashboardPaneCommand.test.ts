import { beforeEach, expect, spyOn, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runLockPath, slugDir } from "@makina/core/checkpoint.ts"
import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { planDirPath, planStatusPath, taskPacketRelPath } from "@makina/core/planPaths.ts"
import { editRunCheckpoint } from "@makina/core/test/dashboardFixtures.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { DASHBOARD_PANE_OPENED_TEXT } from "../src/modPane.ts"
import {
  LEGACY_PANE_REQUEST_ARGUMENT,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TITLE,
  parsePaneModel,
} from "../src/paneModel.ts"
import { panePlanDocRequest, parsePanePlanDocPage } from "../src/panePlanDocModel.ts"
import { panePlansRequest, parsePanePlanPage } from "../src/panePlanModel.ts"
import {
  command,
  commandRunHandler,
  passThrough,
  repository,
  startMainSession as startSession,
  textOf,
} from "./claudeBridgeHarness.ts"
import { engineNow, forgetPaneHolder } from "./claudeDashboardPaneFixtures.ts"
import { startIntegratingRun } from "./claudeLiveRunFixture.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-dashboard-pane-")

/** The slug and title of the plan the pane test writes into its checkout. */
const PANE_PLAN_SLUG = "0001-widget"
const PANE_PLAN_TITLE = "Widget pane title"

beforeEach(forgetPaneHolder)

test("the engine answers the pane argument with the encoded model of the checkout", () =>
  withStateHome("claude-dashboard-pane-engine-", async () => {
    const root = await repository(scratch)
    const model = parsePaneModel(
      textOf(await command(root, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)),
    )
    expect(model?.now.state).toBe("idle")
    expect(model?.now.counts).toEqual({ plans: 0 })
    expect(model?.now.total).toBe(0)
    expect(model?.plans.empty).toBe("No Makina plans in this checkout yet.")
  }))

test("the pane's page request lists the checkout's plans newest first, as the dashboard loaded them", () =>
  withStateHome("claude-dashboard-pane-order-", async () => {
    const root = await repository(scratch)
    const slugs = ["0003-third", "0001-first", "0002-second"]
    await Promise.all(
      slugs.map(async (slug) => {
        const planDir = planDirPath(root, slug)
        await mkdir(planDir, { recursive: true })
        await writeFile(join(planDir, "STATUS.md"), `# Plan — ${slug}\n`)
      }),
    )
    const request = (args: string) => command(root, MOD_REQUEST_COMMAND_NAME, args)
    const head = parsePaneModel(textOf(await request(PANE_REQUEST_ARGUMENT)))
    expect(head?.plans.total).toBe(slugs.length)
    const digest = head?.plans.digest ?? ""
    const page = parsePanePlanPage(textOf(await request(panePlansRequest(digest, 0))))
    expect(page?.rows.map((row) => row.slug)).toEqual(["0003-third", "0002-second", "0001-first"])
    expect(page?.digest).toBe(digest)
  }))

test("a placed pane reads historical packets and notes only when opened, and shows live and completed progress on refresh", () =>
  withStateHome("claude-dashboard-pane-documents-", async () => {
    const root = await repository(scratch)
    const live = "0001-live"
    const landed = "0002-landed"
    await startIntegratingRun(root, live)
    await startIntegratingRun(root, landed)
    const run = slugDir(root, landed)
    await editRunCheckpoint(run, (saved) => {
      saved.phase = "landed"
    })
    await rm(runLockPath(root, landed))
    const dir = planDirPath(root, landed)
    await writeFile(planStatusPath(dir), "# Plan 0002 — Landed\n- **Progress:** 1/1 tasks done.\n")
    await mkdir(join(dir, "notes"))
    const note = join(dir, "notes", "result.md")
    await writeFile(note, "The implementation note.")
    const packet = join(dir, taskPacketRelPath("0101-widget"))
    const request = (args: string) => command(root, MOD_REQUEST_COMMAND_NAME, args)
    const fs = await import("node:fs/promises")
    const reads = spyOn(fs, "readFile")
    try {
      const { view } = await engineNow(root)
      expect(view.blocks.map((block) => block.subject.plan?.slug)).toEqual([live])
      const legacy = parsePaneModel(textOf(await request(LEGACY_PANE_REQUEST_ARGUMENT)))
      expect(legacy?.plans.total).toBe(2)
      expect(legacy?.plans.live).toBeUndefined()
      const head = parsePaneModel(textOf(await request(PANE_REQUEST_ARGUMENT)))
      expect(head?.plans.live?.metrics).toMatchObject([{ index: 1, progress: "1/1 tasks" }])
      const page = parsePanePlanPage(
        textOf(await request(panePlansRequest(head?.plans.digest ?? "", 0))),
      )
      const paths = reads.mock.calls.map(([path]) => String(path))
      expect(paths).not.toContain(note)
      expect(paths).not.toContain(packet)
      expect(page?.rows.map((row) => [row.slug, row.progress])).toEqual([
        [landed, "1/1 tasks done"],
        [live, "1/1 tasks"],
      ])
      const opened = parsePanePlanDocPage(
        textOf(await request(panePlanDocRequest({ plan: landed, start: 0 }))),
      )
      expect(opened?.lines.some((line) => line.text === "The implementation note.")).toBe(true)
    } finally {
      reads.mockRestore()
    }
  }))

test("a malformed page request is refused as an unexpected mod request", () =>
  withStateHome("claude-dashboard-pane-refused-", async () => {
    const root = await repository(scratch)
    const reply = await command(root, MOD_REQUEST_COMMAND_NAME, "--pane-plans nothex 0")
    expect(reply).toMatchObject({ ok: false, reason: "invalid-arguments" })
    expect(JSON.stringify(reply)).toContain("unexpected mod request")
  }))

test("the Now view the engine serves holds the idle view with the plan count, and a run's block once a run is live", () =>
  withStateHome("claude-dashboard-pane-now-", async () => {
    const root = await repository(scratch)
    const idle = await engineNow(root)
    expect(idle.view.blocks).toEqual([])
    expect(idle.view.state).toBe("idle")
    expect(idle.view.idle?.headline).toBe("Nothing is running.")
    await startIntegratingRun(root, "0001-widget")
    const { view } = await engineNow(root)
    expect(view.state).toBe("working")
    expect(view.blocks.map((block) => block.headline)).toEqual(["Final gates"])
    expect(view.counts.plans).toBe(1)
  }))

test(`an interactive /${SUMMARY_COMMAND_NAME} draws the dashboard pane and answers with its open line`, () =>
  withStateHome("claude-dashboard-pane-open-", async () => {
    const root = await repository(scratch)
    const planDir = planDirPath(root, PANE_PLAN_SLUG)
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, "STATUS.md"), `# Plan 0001 — ${PANE_PLAN_TITLE}\n`)
    const { hooks, fake } = await startSession(root, true)
    const opened: unknown[] = []
    fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    fake.ctx.ui.resolve = () => RECORDING_ELEMENTS
    const makina = commandRunHandler(hooks, SUMMARY_COMMAND_NAME)
    expect(await makina(fake.ctx, { args: "" })).toEqual({ text: "Makina dashboard pane is open." })
    expect(opened).toEqual([{ id: PANE_ID, title: PANE_TITLE }])
    expect(fake.toasts).toEqual([DASHBOARD_PANE_OPENED_TEXT])
    expect(DASHBOARD_PANE_OPENED_TEXT).toStartWith(`${PANE_TITLE} `)
    const draw = hooks.get("ui.render:Pane") as (
      ctx: typeof fake.ctx,
      e: { readonly surface: string; readonly component: string; readonly requestId: string },
      next: typeof passThrough,
    ) => Promise<unknown>
    const drawn = await draw(
      fake.ctx,
      { surface: "terminal", component: "Pane", requestId: PANE_ID },
      passThrough,
    )
    const texts = drawnText(drawn)
    expect(texts).toEqual([
      "⬢ Makina",
      "○ idle",
      " Now ",
      " Plans 1 ",
      "Nothing is running.",
      "The watch is off.",
      "UP NEXT ",
      "1",
      "○ ",
      PANE_PLAN_TITLE,
      PANE_PLAN_SLUG,
      `start: /makina-implement ${PANE_PLAN_SLUG}`,
      "Start a plan, or turn on the watch.",
    ])
    const other = { surface: "terminal", component: "Pane", requestId: "other-pane" }
    expect(await draw(fake.ctx, other, passThrough)).toBe(other)
    await (
      hooks.get("session.end") as (
        ctx: typeof fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(fake.ctx, { reason: "test" }, passThrough)
  }))

test(`an interactive /${SUMMARY_COMMAND_NAME} whose pane is not placed answers with the text summary`, () =>
  withStateHome("claude-dashboard-pane-unplaced-", async () => {
    const root = await repository(scratch)
    const { hooks, fake } = await startSession(root, true)
    const opened: unknown[] = []
    fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: false, reason: "narrow terminal" })
    }
    const reply = await commandRunHandler(hooks, SUMMARY_COMMAND_NAME)(fake.ctx, { args: "" })
    expect(opened).toHaveLength(1)
    expect(reply.text).toBe("No Makina plans in this checkout yet.")
    await (
      hooks.get("session.end") as (
        ctx: typeof fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(fake.ctx, { reason: "test" }, passThrough)
  }))

test(`a /${SUMMARY_COMMAND_NAME} outside an interactive session, or with an argument, never opens the pane`, () =>
  withStateHome("claude-dashboard-pane-summary-", async () => {
    const root = await repository(scratch)
    const quiet = await startSession(root, false)
    const opened: unknown[] = []
    quiet.fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    const summary = await commandRunHandler(quiet.hooks, SUMMARY_COMMAND_NAME)(quiet.fake.ctx, {
      args: "",
    })
    expect(summary.text).toBe("No Makina plans in this checkout yet.")
    await (
      quiet.hooks.get("session.end") as (
        ctx: typeof quiet.fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(quiet.fake.ctx, { reason: "test" }, passThrough)

    const interactive = await startSession(root, true)
    interactive.fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    const paged = await commandRunHandler(interactive.hooks, SUMMARY_COMMAND_NAME)(
      interactive.fake.ctx,
      { args: "2" },
    )
    expect(paged.text).not.toBe(DASHBOARD_PANE_OPENED_TEXT)
    expect(opened).toEqual([])
    await (
      interactive.hooks.get("session.end") as (
        ctx: typeof interactive.fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(interactive.fake.ctx, { reason: "test" }, passThrough)
  }))
