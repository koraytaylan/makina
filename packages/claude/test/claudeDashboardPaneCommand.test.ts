import { beforeEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import { FOOTER_TEXT } from "../src/dashboardPaneView.tsx"
import { bindDirectWorkflows } from "../src/directBinding.ts"
import { DASHBOARD_PANE_OPENED_TEXT } from "../src/modPane.ts"
import { PANE_ID, PANE_REQUEST_ARGUMENT, PANE_TITLE, parsePaneModel } from "../src/paneModel.ts"
import { panePlansRequest, parsePanePlanPage } from "../src/panePlanModel.ts"
import { recordRunEvent } from "../src/runEvents.ts"
import {
  command,
  commandRunHandler,
  passThrough,
  repository,
  startMainSession as startSession,
  textOf,
} from "./claudeBridgeHarness.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"
import { clearRunEvents } from "./claudeSessionApiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-dashboard-pane-")

// The run-event ring is process-wide, and other suites in the same process leave events in it.
beforeEach(clearRunEvents)

/** The session the planning-phase test asks for its pane as. */
const PANE_SESSION_ID = "ses_pane"

/** The slug and title of the plan the pane test writes into its checkout. */
const PANE_PLAN_SLUG = "0001-widget"
const PANE_PLAN_TITLE = "Widget pane title"

test("the engine answers the pane argument with the encoded model of the checkout", () =>
  withStateHome("claude-dashboard-pane-engine-", async () => {
    const root = await repository(scratch)
    const model = parsePaneModel(
      textOf(await command(root, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)),
    )
    expect(model).toEqual(dashboardPaneModel([]))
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

test("a malformed page request is refused as an unexpected mod request", () =>
  withStateHome("claude-dashboard-pane-refused-", async () => {
    const root = await repository(scratch)
    const reply = await command(root, MOD_REQUEST_COMMAND_NAME, "--pane-plans nothex 0")
    expect(reply).toMatchObject({ ok: false, reason: "invalid-arguments" })
    expect(JSON.stringify(reply)).toContain("unexpected mod request")
  }))

test("the pane reply carries the asking session's planning phase and the newest run event first, and no phase without a session or a bound core", () =>
  withStateHome("claude-dashboard-pane-planning-", async () => {
    const root = await repository(scratch)
    const sessions: string[] = []
    const unbind = bindDirectWorkflows({
      requestRestatement: () => Promise.reject(new Error("unused")),
      startRestatedPlanning: () => Promise.reject(new Error("unused")),
      startImplementation: () => Promise.reject(new Error("unused")),
      startAutoImplementation: () => Promise.reject(new Error("unused")),
      startItemImplementation: () => Promise.resolve(undefined),
      startRepair: () => Promise.reject(new Error("unused")),
      watch: () => Promise.reject(new Error("unused")),
      planningStatus: (sessionId) => {
        sessions.push(sessionId)
        return { phase: "deciding" }
      },
    })
    recordRunEvent("older pane event")
    recordRunEvent("newest pane event")
    const read = async (sessionId?: string) =>
      parsePaneModel(
        textOf(
          await runHostCommand(
            { projectDir: root, sessionId },
            MOD_REQUEST_COMMAND_NAME,
            PANE_REQUEST_ARGUMENT,
          ),
        ),
      )
    try {
      const asked = await read(PANE_SESSION_ID)
      expect(asked?.planning.rows).toEqual(["Planning: waiting for your decisions"])
      expect(asked?.state).toBe("running")
      expect(asked?.events.rows.slice(0, 2)).toEqual(["newest pane event", "older pane event"])
      expect((await read())?.planning.rows).toEqual([])
      expect(sessions).toEqual([PANE_SESSION_ID])
    } finally {
      unbind()
      clearRunEvents()
    }
    expect((await read(PANE_SESSION_ID))?.planning.rows).toEqual([])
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
    expect(drawnText(drawn)).toEqual([
      "⬢ Makina",
      "○ idle",
      "idle; no run is live; 1 plan.",
      "PLANS ",
      "1",
      "○ ",
      PANE_PLAN_SLUG,
      ` ${PANE_PLAN_TITLE}`,
      "—",
      "",
      FOOTER_TEXT,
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
