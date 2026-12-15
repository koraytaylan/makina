import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  MODEL_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { LOCAL_FACTORY_SETTINGS } from "@makina/core/gitStatus.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { commandLabel, commandUsage, MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { SAVE_BUSY_TEXT, SETTINGS_PANE_OPENED_TEXT } from "../src/modSettings.ts"
import type { ModHookContext, ModUiRender } from "../src/modTypes.js"
import { PANE_ID } from "../src/paneModel.ts"
import { SETTINGS_PANE_ID, SETTINGS_PANE_TITLE } from "../src/settingsPane.ts"
import {
  command,
  commandRunHandler,
  configFile,
  inSession,
  passThrough,
  repository,
  textOf,
} from "./claudeBridgeHarness.ts"
import { drawnForm, drawnText, RECORDING_FORM_ELEMENTS } from "./claudeModUiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-settings-pane-mod-")

/** The concurrency the panel tests save, and the bound on waiting for a save to show. */
const SAVED_CONCURRENCY = 3
const SAVE_WAIT = { attempts: 200, intervalMs: 10 }

type Session = Parameters<Parameters<typeof inSession>[2]>[0]

/** The panes the mod opened, and the redraws it asked for, with every pane placed unless `placed` is false. */
function panelSurface(ctx: ModHookContext, placed = true) {
  const opened: unknown[] = []
  const redraws = { count: 0 }
  ctx.ui.open = (pane) => {
    opened.push(pane)
    return Promise.resolve({ isPlaced: placed })
  }
  ctx.ui.invalidate = () => {
    redraws.count += 1
  }
  ctx.ui.resolve = () => RECORDING_FORM_ELEMENTS
  return { opened, redraws }
}

/** Draws one pane through the mod's Pane render hook. */
function drawPane(session: Session, requestId: string): Promise<unknown> {
  const draw = session.hooks.get("ui.render:Pane") as (
    ctx: ModHookContext,
    e: ModUiRender,
    next: typeof passThrough,
  ) => Promise<unknown>
  return draw(session.fake.ctx, { surface: "terminal", component: "Pane", requestId }, passThrough)
}

/** Runs a bare command in the session. */
async function bare(session: Session, name: string): Promise<string> {
  const reply = await commandRunHandler(session.hooks, name)(session.fake.ctx, { args: "" })
  return reply.text
}

/** Calls one drawn form element's action, then waits for the redraw its save asks for; a save that never redraws fails the test. */
async function actOn(
  session: Session,
  redraws: { count: number },
  key: string,
  value: string,
): Promise<void> {
  const before = redraws.count
  const form = drawnForm(await drawPane(session, SETTINGS_PANE_ID), key)
  const act = (form.onSubmit ?? form.onSelect) as (value: string) => void
  act(value)
  if (!(await pollUntil(() => redraws.count > before, SAVE_WAIT))) {
    throw new Error(`the save through ${key} never redrew the panel`)
  }
}

test(`a bare interactive /${CONFIG_COMMAND_NAME} opens the focused settings panel, and Enter on a field saves through the engine`, () =>
  withStateHome("claude-settings-pane-open-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      const { opened, redraws } = panelSurface(session.fake.ctx)
      expect(await bare(session, CONFIG_COMMAND_NAME)).toBe(SETTINGS_PANE_OPENED_TEXT)
      expect(session.fake.toasts).toEqual([])
      expect(opened).toEqual([
        {
          id: SETTINGS_PANE_ID,
          title: SETTINGS_PANE_TITLE,
          focus: true,
          closeOnEscape: true,
          holdToasts: true,
        },
      ])
      const tree = await drawPane(session, SETTINGS_PANE_ID)
      expect(drawnForm(tree, `setting:${BASE_BRANCH_CONFIG_KEY}`).autoFocus).toBe(true)
      await actOn(session, redraws, `setting:${CONCURRENCY_CONFIG_KEY}`, String(SAVED_CONCURRENCY))
      const after = await drawPane(session, SETTINGS_PANE_ID)
      expect(drawnText(after)).toContain(`${CONCURRENCY_CONFIG_KEY} set to ${SAVED_CONCURRENCY}.`)
      expect(drawnForm(after, `setting:${CONCURRENCY_CONFIG_KEY}`).value).toBe(
        String(SAVED_CONCURRENCY),
      )
      expect(parseFactoryConfig((await configFile(root)) ?? "").concurrency).toBe(SAVED_CONCURRENCY)
    })
  }))

test("a value the engine refuses shows its refusal on the message line, and nothing is written", () =>
  withStateHome("claude-settings-pane-refused-", async () => {
    const root = await repository(scratch)
    textOf(
      await command(root, CONFIG_COMMAND_NAME, `${CONCURRENCY_CONFIG_KEY} ${SAVED_CONCURRENCY}`),
    )
    const seeded = await configFile(root)
    await inSession(root, true, async (session) => {
      const { redraws } = panelSurface(session.fake.ctx)
      await bare(session, CONFIG_COMMAND_NAME)
      await actOn(session, redraws, `setting:${CONCURRENCY_CONFIG_KEY}`, "0")
      const text = drawnText(await drawPane(session, SETTINGS_PANE_ID)).join("\n")
      expect(text).toContain(`${CONCURRENCY_CONFIG_KEY} must be an integer >= 1`)
      await actOn(session, redraws, "model:reviewer", "bogus")
      const refusal = drawnText(await drawPane(session, SETTINGS_PANE_ID)).join("\n")
      expect(refusal).toContain('"bogus" is not a Claude Code model reference')
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test(`a bare interactive /${MODEL_COMMAND_NAME} opens the panel at the role pickers, and a pick saves the role's model`, () =>
  withStateHome("claude-settings-pane-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      const { opened, redraws } = panelSurface(session.fake.ctx)
      expect(await bare(session, MODEL_COMMAND_NAME)).toBe(SETTINGS_PANE_OPENED_TEXT)
      expect(opened).toHaveLength(1)
      const tree = await drawPane(session, SETTINGS_PANE_ID)
      expect(drawnForm(tree, "model:architect").autoFocus).toBe(true)
      expect(drawnForm(tree, `setting:${BASE_BRANCH_CONFIG_KEY}`).autoFocus).toBeUndefined()
      await actOn(session, redraws, "model:reviewer", "opus#high")
      const after = await drawPane(session, SETTINGS_PANE_ID)
      expect(drawnForm(after, "model:reviewer").value).toBe("opus#high")
      expect(parseFactoryConfig((await configFile(root)) ?? "").models.reviewer).toBe("opus#high")
      await actOn(session, redraws, "model:reviewer", INHERIT_MODEL)
      expect(parseFactoryConfig((await configFile(root)) ?? "").models.reviewer).toBeUndefined()
    })
  }))

test("a save while another runs is refused on the message line and writes nothing", () =>
  withStateHome("claude-settings-pane-busy-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      const { redraws } = panelSurface(session.fake.ctx)
      await bare(session, CONFIG_COMMAND_NAME)
      const tree = await drawPane(session, SETTINGS_PANE_ID)
      const save = drawnForm(tree, `setting:${CONCURRENCY_CONFIG_KEY}`).onSubmit as (
        value: string,
      ) => void
      const before = redraws.count
      save(String(SAVED_CONCURRENCY))
      save("4")
      expect(drawnText(await drawPane(session, SETTINGS_PANE_ID))).toContain(SAVE_BUSY_TEXT)
      expect(await pollUntil(() => redraws.count > before + 1, SAVE_WAIT)).toBe(true)
      expect(parseFactoryConfig((await configFile(root)) ?? "").concurrency).toBe(SAVED_CONCURRENCY)
    })
  }))

test("settings the engine cannot read show the cause on the panel, never the internal request command", () =>
  withStateHome("claude-settings-pane-unreadable-", async () => {
    const root = await repository(scratch)
    const settings = join(root, LOCAL_FACTORY_SETTINGS)
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, "concurrency = [\n")
    await inSession(root, true, async (session) => {
      panelSurface(session.fake.ctx)
      expect(await bare(session, CONFIG_COMMAND_NAME)).toBe(SETTINGS_PANE_OPENED_TEXT)
      const text = drawnText(await drawPane(session, SETTINGS_PANE_ID)).join("\n")
      expect(text).toContain("the settings request did not run")
      expect(text).not.toContain(commandLabel(MOD_REQUEST_COMMAND_NAME))
    })
  }))

test("a panel that is not placed leaves the bare commands to the engine", () =>
  withStateHome("claude-settings-pane-unplaced-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      const { opened } = panelSurface(session.fake.ctx, false)
      expect(await bare(session, CONFIG_COMMAND_NAME)).toContain(`${CONCURRENCY_CONFIG_KEY} = `)
      expect(await bare(session, MODEL_COMMAND_NAME)).toBe(
        `Usage: ${commandUsage(MODEL_COMMAND_NAME)}`,
      )
      expect(opened).toHaveLength(2)
    })
  }))

test("the typed forms and a non-interactive session never open the panel", () =>
  withStateHome("claude-settings-pane-typed-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      const { opened } = panelSurface(session.fake.ctx)
      const reply = await commandRunHandler(session.hooks, CONFIG_COMMAND_NAME)(session.fake.ctx, {
        args: `${CONCURRENCY_CONFIG_KEY} ${SAVED_CONCURRENCY}`,
      })
      expect(reply.text).toBe(`${CONCURRENCY_CONFIG_KEY} set to ${SAVED_CONCURRENCY}.`)
      expect(opened).toEqual([])
    })
    await inSession(root, false, async (session) => {
      const { opened } = panelSurface(session.fake.ctx)
      expect(await bare(session, CONFIG_COMMAND_NAME)).toContain(
        `${CONCURRENCY_CONFIG_KEY} = ${SAVED_CONCURRENCY}`,
      )
      expect(opened).toEqual([])
    })
  }))

test("the Pane render hook still draws the dashboard and passes other panes through", () =>
  withStateHome("claude-settings-pane-dispatch-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async (session) => {
      panelSurface(session.fake.ctx)
      expect(drawnText(await drawPane(session, PANE_ID)).length).toBeGreaterThan(0)
      expect(await drawPane(session, "someone-else")).toEqual({
        surface: "terminal",
        component: "Pane",
        requestId: "someone-else",
      })
    })
  }))
