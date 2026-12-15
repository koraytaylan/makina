import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  CONFIRM_FLAG,
  INIT_COMMAND_TEXT,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  SUMMARY_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "@makina/core/errorMessage.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { within } from "@makina/core/test/timing.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import {
  BRIDGE_COMMAND_CALL,
  bridgeRefusal,
  MAX_COMMAND_TEXT_CHARS,
} from "../src/bridgeProtocol.ts"
import { CLAUDE_COMMAND_CATALOG, commandLabel } from "../src/commandCatalog.ts"
import { NO_PLANS_TEXT } from "../src/dashboardSummary.ts"
import { ENGINE_ADDRESS_REGISTRY_NAME } from "../src/modSupport.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/roleRegistry.ts"
import {
  captureMod,
  command,
  commandRunHandler,
  configFile,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  reasonOf,
  repository,
  type SessionStartHandler,
  textOf,
} from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-commands-")

/** The status the engine server answers, before the call runs, a request whose credential it refuses. */
const UNAUTHORIZED_STATUS = 401

/** Digits of a page number past what a JavaScript number holds exactly, so a converted echo would misprint it. */
const DIGITS_TOO_LARGE_FOR_A_NUMBER = 400

/** Plans in the paged checkout: enough that their summary lines take more than one reply. */
const PAGED_PLAN_COUNT = 90
/** Zero-padded width of the plan number that starts each paged slug. */
const PAGED_PLAN_NUMBER_WIDTH = 4
/** Title width of each paged plan, so every summary line is long and the checkout pages. */
const PAGED_TITLE_WIDTH = 100
/** A summary line's slug, a page's shown range, and the pointer a page gives to the next one. */
const SUMMARY_SLUG_LINE = /^(?<slug>\d{4}-plan) \(/u
const SHOWN_RANGE = new RegExp(`Plans (\\d+)-(\\d+) of ${PAGED_PLAN_COUNT} shown`, "u")
const NEXT_PAGE_POINTER = new RegExp(
  `run /${SUMMARY_COMMAND_NAME} (\\d+) for the next page\\.$`,
  "mu",
)

/** Publishes `count` plans under docs/plans, each with one task and a title long enough to page the summary. */
async function publishPlans(root: string, count: number): Promise<void> {
  await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const number = String(index + 1).padStart(PAGED_PLAN_NUMBER_WIDTH, "0")
      const plan = join(root, "docs", "plans", `${number}-plan`)
      await mkdir(join(plan, "tasks"), { recursive: true })
      await writeFile(
        join(plan, "STATUS.md"),
        `# Plan ${number} — ${"w".repeat(PAGED_TITLE_WIDTH)}\n- **Status:** Pending.\n- **Progress:** 0/1 tasks.\n- **Outcome:** Pending.\n`,
      )
      await writeFile(join(plan, "PLAN.md"), "# Plan\nBuild the widget.\n")
      await writeFile(
        join(plan, "tasks", "0101-widget.md"),
        "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
      )
    }),
  )
}

test("an unknown command name is refused as unknown-command and runs nothing", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, "makina-not-a-command"))).toBe("unknown-command")
  expect(await configFile(root)).toBeUndefined()
})

test(`/${SUMMARY_COMMAND_NAME} reports that a checkout without plans has none yet`, async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, SUMMARY_COMMAND_NAME))).toBe(NO_PLANS_TEXT)
})

test(`/${SUMMARY_COMMAND_NAME} refuses arguments other than a page number, and a page it does not have`, async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, SUMMARY_COMMAND_NAME, "--json"))).toBe("command-failed")
  const zero = await command(root, SUMMARY_COMMAND_NAME, "0")
  expect(reasonOf(zero)).toBe("command-failed")
  expect(zero).toMatchObject({ message: expect.stringContaining('unexpected argument "0"') })
  const missing = await command(root, SUMMARY_COMMAND_NAME, "2")
  expect(reasonOf(missing)).toBe("command-failed")
  expect(missing).toMatchObject({
    message: expect.stringContaining("no page 2; the last page is 1"),
  })
  expect(textOf(await command(root, SUMMARY_COMMAND_NAME, "1"))).toBe(NO_PLANS_TEXT)
})

test(`/${SUMMARY_COMMAND_NAME} [page] shows each page of a checkout too large for one reply, and every plan appears once`, async () => {
  const root = await repository(scratch)
  await publishPlans(root, PAGED_PLAN_COUNT)
  const pages: string[] = []
  let page = "1"
  await repeatSequentially(async (attempt) => {
    if (attempt === PAGED_PLAN_COUNT) {
      throw new Error("the paged summary never reaches its last page")
    }
    const text = textOf(await command(root, SUMMARY_COMMAND_NAME, page))
    pages.push(text)
    const next = text.match(NEXT_PAGE_POINTER)
    if (next === null) {
      return "last"
    }
    page = next[1] ?? ""
    return REPEAT
  })
  expect(pages.length).toBeGreaterThan(2)
  const header = pages[0]?.split("\n")[0]
  const slugs: string[] = []
  let shownBefore = 0
  for (const text of pages) {
    const lines = text.split("\n")
    expect(lines[0]).toBe(header)
    const pageSlugs = lines.flatMap((line) => line.match(SUMMARY_SLUG_LINE)?.groups?.slug ?? [])
    slugs.push(...pageSlugs)
    const range = text.match(SHOWN_RANGE)
    expect(range).not.toBeNull()
    expect(Number(range?.[1])).toBe(shownBefore + 1)
    expect(Number(range?.[2]) - Number(range?.[1]) + 1).toBe(pageSlugs.length)
    shownBefore += pageSlugs.length
  }
  expect(pages.at(-1)).toMatch(new RegExp(`of ${PAGED_PLAN_COUNT} shown\\.$`, "u"))
  expect(shownBefore).toBe(PAGED_PLAN_COUNT)
  expect(new Set(slugs).size).toBe(PAGED_PLAN_COUNT)
  const past = await command(root, SUMMARY_COMMAND_NAME, String(pages.length + 1))
  expect(past).toMatchObject({
    message: expect.stringContaining(
      `no page ${pages.length + 1}; the last page is ${pages.length}`,
    ),
  })
})

test("each mod command's usage line names its arguments as the catalog spells them", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, CONFIG_COMMAND_NAME, BASE_BRANCH_CONFIG_KEY))).toBe(
    `Usage: /${CONFIG_COMMAND_NAME} <${CONFIG_EDIT_KEYS.join("|")}> <value>`,
  )
  expect(textOf(await command(root, MODEL_COMMAND_NAME, "architect"))).toBe(
    `Usage: /${MODEL_COMMAND_NAME} <role> <model-and-effort or ${INHERIT_MODEL}>`,
  )
  expect(textOf(await command(root, STOP_PLAN_COMMAND_TEXT.name, ""))).toBe(
    `Usage: /${STOP_PLAN_COMMAND_TEXT.name} <plan>, for example /${STOP_PLAN_COMMAND_TEXT.name} 1`,
  )
  expect(await command(root, STOP_COMMAND_NAME, "extra")).toMatchObject({
    message: expect.stringContaining(`usage: /${STOP_COMMAND_NAME} [${CONFIRM_FLAG}]`),
  })
  expect(await command(root, MODEL_RESET_COMMAND_NAME, "extra")).toMatchObject({
    message: expect.stringContaining(`usage: /${MODEL_RESET_COMMAND_NAME} [${CONFIRM_FLAG}]`),
  })
  expect(await command(root, SUMMARY_COMMAND_NAME, "1 2")).toMatchObject({
    message: expect.stringContaining(`usage: /${SUMMARY_COMMAND_NAME} [page]`),
  })
})

test(`/${SUMMARY_COMMAND_NAME} names a page number too large for a number as the person typed it`, async () => {
  const root = await repository(scratch)
  const digits = "1".repeat(DIGITS_TOO_LARGE_FOR_A_NUMBER)
  const refused = await command(root, SUMMARY_COMMAND_NAME, digits)
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused).toMatchObject({
    message: expect.stringContaining(`no page ${digits}; the last page is 1`),
  })
})

test(`/${INIT_COMMAND_TEXT.name} initializes a new folder on the branch Git gives it and says where to restart`, async () => {
  const root = await scratch()
  const given = await sh(root, "git init -q probe && git -C probe branch --show-current")
  const text = textOf(await command(root, INIT_COMMAND_TEXT.name, "fresh"))
  expect(text).toContain("Claude Code cannot move this session; restart it in ")
  expect(text).toContain("fresh")
  const branch = await sh(`${root}/fresh`, "git rev-parse --abbrev-ref HEAD")
  expect(branch.output.trim()).toBe(given.output.trim())
})

test(`/${INIT_COMMAND_TEXT.name} in the session's own folder names no restart`, async () => {
  const root = await scratch()
  await sh(root, `git init -q -b ${DEFAULT_BASE_BRANCH}`)
  const text = textOf(await command(root, INIT_COMMAND_TEXT.name, ""))
  expect(text).toContain("Makina initialized in ")
  expect(text).not.toContain("restart it in")
})

test("the mod registers every catalog command with Claude Code when the main session starts", async () => {
  const root = await repository(scratch)
  const { ctx, registered } = modContext(root, engineFor(engineBridge(root)))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  expect(registered).toEqual(CLAUDE_COMMAND_CATALOG.map((spec) => spec.name))
})

test("a mod command runs in the engine over the bridge and shows the engine's text, asking once where its engine listens", async () => {
  const root = await repository(scratch)
  const { ctx, calls, server } = modContext(root, engineFor(engineBridge(root)))
  // The learned engine address is kept for the process, so the test starts from a mod that has learned none.
  delete (globalThis as Record<symbol, unknown>)[registryKey(ENGINE_ADDRESS_REGISTRY_NAME)]
  const run = commandRunHandler(captureMod(), SUMMARY_COMMAND_NAME)
  expect(await run(ctx, { args: "" })).toEqual({ text: NO_PLANS_TEXT })
  expect(calls).toEqual([BRIDGE_COMMAND_CALL])
  expect(await run(ctx, { args: "" })).toEqual({ text: NO_PLANS_TEXT })
  expect(calls).toEqual([BRIDGE_COMMAND_CALL, BRIDGE_COMMAND_CALL])
  expect(server.hellos.count).toBe(1)
})

test("a failure to reach Claude Code is shown as one printable line in the reply and the toast", async () => {
  const root = await repository(scratch)
  const { ctx, toasts } = modContext(root, () => Promise.reject(new Error("engine\nis gone")))
  const failed = await commandRunHandler(captureMod(), SUMMARY_COMMAND_NAME)(ctx, { args: "" })
  expect(failed.text).toBe(
    `${commandLabel(SUMMARY_COMMAND_NAME)} did not reach the Makina engine: ${UNEXPECTED_FAILURE_CAUSE}: engine is gone`,
  )
  expect(toasts).toEqual([failed.text])
})

test("a reply the mod cannot read is shown as a failure to reach Claude Code, without the internal call name", async () => {
  const root = await repository(scratch)
  const { ctx, toasts } = modContext(root, () => ({ ok: true }))
  const failed = await commandRunHandler(captureMod(), SUMMARY_COMMAND_NAME)(ctx, { args: "" })
  expect(failed.text).toStartWith(
    `${commandLabel(SUMMARY_COMMAND_NAME)} did not reach the Makina engine: `,
  )
  expect(failed.text).not.toContain(BRIDGE_COMMAND_CALL)
  expect(toasts).toEqual([failed.text])
})

test("a long failure to reach Claude Code is shown cut, and stays within the command text limit", async () => {
  const root = await repository(scratch)
  const longError = "e".repeat(MAX_COMMAND_TEXT_CHARS * 2)
  const { ctx, toasts } = modContext(root, () => Promise.reject(new Error(longError)))
  const failed = await commandRunHandler(captureMod(), SUMMARY_COMMAND_NAME)(ctx, { args: "" })
  expect(failed.text.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(failed.text).toContain(
    `/${SUMMARY_COMMAND_NAME} did not reach the Makina engine: ${UNEXPECTED_FAILURE_CAUSE}`,
  )
  expect(failed.text).toContain("eeee")
  expect(toasts).toHaveLength(1)
})

test("an engine reply longer than the command text limit is bounded before the mod shows it", async () => {
  const root = await repository(scratch)
  const oversized = { ok: true, text: "t".repeat(MAX_COMMAND_TEXT_CHARS * 2) }
  const { ctx } = modContext(root, () => oversized)
  const shown = await commandRunHandler(captureMod(), SUMMARY_COMMAND_NAME)(ctx, { args: "" })
  expect(shown.text.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
})

test("a command failure outside its refusals is bounded to the command text limit", async () => {
  const root = await repository(scratch)
  const failed = await command(root, SUMMARY_COMMAND_NAME, "z".repeat(MAX_COMMAND_TEXT_CHARS * 2))
  if (failed.ok) {
    throw new Error("expected a refusal")
  }
  expect(failed.reason).toBe("command-failed")
  expect(failed.message).toContain("did not run")
  expect(failed.message.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
})

test("a mod command shows the engine's refusal, or a failure to reach it, as its text", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const unauthorized = bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
  const refusing = modContext(root, () => ({ httpStatus: UNAUTHORIZED_STATUS, body: unauthorized }))
  const refused = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(refusing.ctx, {
    args: "concurrency 4",
  })
  expect(refused.text).toBe(UNAUTHORIZED_MESSAGE)
  const unreachable = modContext(root, () => Promise.reject(new Error("engine is gone")))
  const failed = await commandRunHandler(hooks, SUMMARY_COMMAND_NAME)(unreachable.ctx, { args: "" })
  expect(failed.text).toContain(
    `/${SUMMARY_COMMAND_NAME} did not reach the Makina engine: ${UNEXPECTED_FAILURE_CAUSE}`,
  )
  expect(await configFile(root)).toBeUndefined()
})
