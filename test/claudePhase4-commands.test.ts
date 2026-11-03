import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { liveApprovals, startApprovalControl } from "../src/approvalControl.ts"
import { BRIDGE_COMMAND_TOOL, MAX_COMMAND_ARGS_LENGTH } from "../src/claude/bridgeProtocol.ts"
import { parseHostCommandResult, parseToolPayload } from "../src/claude/bridgeReplies.ts"
import { CLAUDE_COMMAND_CATALOG, CONFIRM_FLAG } from "../src/claude/commandCatalog.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { NO_PLANS_TEXT } from "../src/claude/dashboardSummary.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/claude/register.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { routeCall } from "../src/claude/toolRouter.ts"
import { loadFactoryConfig } from "../src/config.ts"
import { repositoryRoot } from "../src/git.ts"
import { REPEAT, repeatSequentially } from "../src/sequential.ts"
import {
  bridgeCommand,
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
  type ToolCallHandler,
  type TurnStartHandler,
  textOf,
} from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN, signal } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"
import { within } from "./timing.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-commands-")

/** A concurrency the config tests set and read back. */
const CONCURRENCY = 3

/** The setting lines /makina-config prints, one per line. */
const BASE_BRANCH_LINE = /^base_branch = \S+$/mu
const LAND_STRATEGY_LINE = /^land_strategy = \S+$/mu
const CONCURRENCY_LINE = /^concurrency = \d+$/mu
/** The usage line /makina-stop-plan prints without a plan. */
const STOP_PLAN_USAGE = /^Usage: \/makina-stop-plan <plan>/u
/** The usage line /makina-model prints without its arguments. */
const MODEL_USAGE = /^Usage: /u
/** Digits of a page number past what a JavaScript number holds exactly, so a converted echo would misprint it. */
const DIGITS_TOO_LARGE_FOR_A_NUMBER = 400
/** The text /makina-stop prints when no run or approval is live. */
const NOTHING_LIVE = "Nothing relevant is running; no Makina runs or plan approvals were stopped."
/** The failed-target line /makina-stop prints when the run listing cannot be read. */
const UNREADABLE_RUNS_LINE = "stop failed for Makina runs: state unreadable"

/** Makes the run state listing fail: a file where the factory state directory belongs gives ENOTDIR. */
async function unreadableRunState(root: string): Promise<void> {
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory"), "not a directory\n")
}

/** Plans in the paged checkout: enough that their summary lines take more than one reply. */
const PAGED_PLAN_COUNT = 90
/** Zero-padded width of the plan number that starts each paged slug. */
const PAGED_PLAN_NUMBER_WIDTH = 4
/** Title width of each paged plan, so every summary line is long and the checkout pages. */
const PAGED_TITLE_WIDTH = 100
/** A summary line's slug, a page's shown range, and the pointer a page gives to the next one. */
const SUMMARY_SLUG_LINE = /^(\d{4}-plan) \(/u
const SHOWN_RANGE = new RegExp(`Plans (\\d+)-(\\d+) of ${PAGED_PLAN_COUNT} shown`, "u")
const NEXT_PAGE_POINTER = /run \/makina (\d+) for the next page\.$/mu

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

test("the catalog names exactly the Phase 4 mod commands, and the confirmation flag is --yes", () => {
  expect(CLAUDE_COMMAND_CATALOG.map((spec) => spec.name)).toEqual([
    "makina-init",
    "makina-stop",
    "makina-stop-plan",
    "makina-config",
    "makina-model",
    "makina-model-reset",
    "makina",
  ])
  expect(CONFIRM_FLAG).toBe("--yes")
})

test("an unknown command name is refused as unknown-command and runs nothing", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, "makina-approve"))).toBe("unknown-command")
  expect(await configFile(root)).toBeUndefined()
})

test("/makina reports that a checkout without plans has none yet", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, "makina"))).toBe(NO_PLANS_TEXT)
})

test("/makina refuses arguments other than a page number, and a page it does not have", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, "makina", "--json"))).toBe("command-failed")
  const zero = await command(root, "makina", "0")
  expect(reasonOf(zero)).toBe("command-failed")
  expect(zero).toMatchObject({ message: expect.stringContaining('unexpected argument "0"') })
  const missing = await command(root, "makina", "2")
  expect(reasonOf(missing)).toBe("command-failed")
  expect(missing).toMatchObject({
    message: expect.stringContaining("no page 2; the last page is 1"),
  })
  expect(textOf(await command(root, "makina", "1"))).toBe(NO_PLANS_TEXT)
})

test("/makina <page> shows each page of a checkout too large for one reply, and every plan appears once", async () => {
  const root = await repository(scratch)
  await publishPlans(root, PAGED_PLAN_COUNT)
  const pages: string[] = []
  let page = "1"
  await repeatSequentially(async (attempt) => {
    if (attempt === PAGED_PLAN_COUNT) {
      throw new Error("the paged summary never reaches its last page")
    }
    const text = textOf(await command(root, "makina", page))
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
  for (const [index, text] of pages.entries()) {
    const lines = text.split("\n")
    expect(lines[0]).toBe(header)
    const pageSlugs = lines.flatMap((line) => line.match(SUMMARY_SLUG_LINE)?.[1] ?? [])
    slugs.push(...pageSlugs)
    const range = text.match(SHOWN_RANGE)
    expect(range).not.toBeNull()
    expect(Number(range?.[1])).toBe(shownBefore + 1)
    expect(Number(range?.[2]) - Number(range?.[1]) + 1).toBe(pageSlugs.length)
    shownBefore += pageSlugs.length
    if (index === pages.length - 1) {
      expect(text).toMatch(new RegExp(`of ${PAGED_PLAN_COUNT} shown\\.$`, "u"))
    }
  }
  expect(shownBefore).toBe(PAGED_PLAN_COUNT)
  expect(new Set(slugs).size).toBe(PAGED_PLAN_COUNT)
  const past = await command(root, "makina", String(pages.length + 1))
  expect(past).toMatchObject({
    message: expect.stringContaining(
      `no page ${pages.length + 1}; the last page is ${pages.length}`,
    ),
  })
})

test("each mod command's usage line names its arguments as the catalog spells them", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, "makina-config", "base_branch"))).toBe(
    "Usage: /makina-config <base_branch|land_strategy|concurrency> <value>",
  )
  expect(textOf(await command(root, "makina-model", "architect"))).toBe(
    "Usage: /makina-model <role> <model-and-effort or inherit>",
  )
  expect(textOf(await command(root, "makina-stop-plan", ""))).toBe(
    "Usage: /makina-stop-plan <plan>, for example /makina-stop-plan 1",
  )
  expect(await command(root, "makina-stop", "extra")).toMatchObject({
    message: expect.stringContaining("usage: /makina-stop [--yes]"),
  })
  expect(await command(root, "makina-model-reset", "extra")).toMatchObject({
    message: expect.stringContaining("usage: /makina-model-reset [--yes]"),
  })
  expect(await command(root, "makina", "1 2")).toMatchObject({
    message: expect.stringContaining("usage: /makina [page]"),
  })
})

test("/makina names a page number too large for a number as the person typed it", async () => {
  const root = await repository(scratch)
  const digits = "1".repeat(DIGITS_TOO_LARGE_FOR_A_NUMBER)
  const refused = await command(root, "makina", digits)
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused).toMatchObject({
    message: expect.stringContaining(`no page ${digits}; the last page is 1`),
  })
})

test("/makina-config shows the factory settings when the checkout has no config file", async () => {
  const root = await repository(scratch)
  const text = textOf(await command(root, "makina-config"))
  expect(text).toMatch(BASE_BRANCH_LINE)
  expect(text).toMatch(LAND_STRATEGY_LINE)
  expect(text).toMatch(CONCURRENCY_LINE)
  expect(await configFile(root)).toBeUndefined()
})

test("/makina-config sets concurrency, and repeating the same value changes nothing", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, "makina-config", `concurrency ${CONCURRENCY}`))).toBe(
    `concurrency set to ${CONCURRENCY}.`,
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(CONCURRENCY)
  expect(textOf(await command(root, "makina-config", `concurrency ${CONCURRENCY}`))).toBe(
    `concurrency is already ${CONCURRENCY}; nothing changed.`,
  )
})

test("/makina-config refuses an unknown setting and leaves the checkout without a config file", async () => {
  const root = await repository(scratch)
  const refused = await command(root, "makina-config", "reviewers 2")
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused.ok === false && refused.message).toContain("unknown setting")
  expect(await configFile(root)).toBeUndefined()
})

test("/makina-model sets a role override, and inherit removes it", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, "makina-model", "architect sonnet#high"))).toBe(
    "Architect model set to sonnet#high; the chat model is unchanged.",
  )
  expect((await loadFactoryConfig(root)).models.architect).toBe("sonnet#high")
  expect(textOf(await command(root, "makina-model", "architect inherit"))).toBe(
    "Architect model set to the main chat model; the chat model is unchanged.",
  )
  expect((await loadFactoryConfig(root)).models.architect).toBeUndefined()
})

test("/makina-model refuses a reference outside the Claude grammar and writes nothing", async () => {
  const root = await repository(scratch)
  const refused = await command(root, "makina-model", "developer gpt-4")
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused.ok === false && refused.message).toContain("not a Claude Code model reference")
  expect(await configFile(root)).toBeUndefined()
})

test("/makina-model refuses an unknown role and prints usage for a missing reference", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, "makina-model", "tester sonnet#high"))).toBe("command-failed")
  expect(textOf(await command(root, "makina-model", "architect"))).toMatch(MODEL_USAGE)
  expect(await configFile(root)).toBeUndefined()
})

test("/makina-model-reset without --yes names the reset and keeps every override", async () => {
  const root = await repository(scratch)
  await command(root, "makina-model", "reviewer haiku#low")
  expect(textOf(await command(root, "makina-model-reset"))).toContain("--yes")
  expect((await loadFactoryConfig(root)).models.reviewer).toBe("haiku#low")
})

test("/makina-model-reset --yes removes every role override, and a second reset finds none", async () => {
  const root = await repository(scratch)
  await command(root, "makina-model", "reviewer haiku#low")
  await command(root, "makina-model", "developer sonnet#max")
  expect(textOf(await command(root, "makina-model-reset", "--yes"))).toBe(
    "All roles use the main chat model now; the chat model is unchanged.",
  )
  expect((await loadFactoryConfig(root)).models).toEqual({})
  expect(textOf(await command(root, "makina-model-reset", "--yes"))).toBe(
    "No role model preferences to remove; every role already inherits the main chat model.",
  )
})

test("/makina-stop with nothing live is refused as nothing-to-stop, with or without --yes", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-empty-", async () => {
    const [plain, confirmed] = await Promise.all([
      command(root, "makina-stop"),
      command(root, "makina-stop", CONFIRM_FLAG),
    ])
    for (const refused of [plain, confirmed]) {
      expect(reasonOf(refused)).toBe("nothing-to-stop")
      expect(refused.ok === false && refused.message).toBe(NOTHING_LIVE)
    }
  })
})

test("a confirmed /makina-stop whose every marker fails is refused with the failure text", async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  await withStateHome("phase4-stop-failed-", async () => {
    const refused = await command(root, "makina-stop", CONFIRM_FLAG)
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain(UNREADABLE_RUNS_LINE)
    expect(refused.ok === false && refused.message).not.toContain("Role sessions honor")
  })
})

test("a confirmed /makina-stop that stops one target and fails another succeeds and names both", async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  await withStateHome("phase4-stop-partial-", async () => {
    const checkout = await repositoryRoot(root)
    const control = await startApprovalControl(checkout, new AbortController().signal)
    try {
      const [approval] = await liveApprovals(checkout)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      const text = textOf(await command(root, "makina-stop", CONFIRM_FLAG))
      expect(text).toContain(`stop requested for plan approval ${approval.token}`)
      expect(text).toContain(UNREADABLE_RUNS_LINE)
    } finally {
      await control.dispose()
    }
  })
})

test("/makina-stop refuses extra arguments before it looks at any run", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-args-", async () => {
    const refused = await command(root, "makina-stop", "--now --yes")
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain("unexpected argument")
  })
})

test("/makina-stop-plan without a plan prints its usage and stops nothing", async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, "makina-stop-plan"))).toMatch(STOP_PLAN_USAGE)
})

test("/makina-stop-plan for a plan that does not exist is refused and writes no stop marker", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-plan-", async () => {
    const refused = await command(root, "makina-stop-plan", "no-such-plan")
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain("/makina-stop-plan did not run")
  })
})

test("/makina-init initializes a new folder on develop and says where to restart", async () => {
  const root = await scratch()
  const text = textOf(await command(root, "makina-init", "fresh"))
  expect(text).toContain("Claude Code cannot move this session; restart it in ")
  expect(text).toContain("fresh")
  const branch = await sh(`${root}/fresh`, "git rev-parse --abbrev-ref HEAD")
  expect(branch.output.trim()).toBe("develop")
})

test("host_command runs a command through the bridge and returns its text", async () => {
  const root = await repository(scratch)
  const bridge = engineBridge(root)
  expect(textOf(await bridgeCommand(bridge, "makina", ""))).toBe(NO_PLANS_TEXT)
  expect(textOf(await bridgeCommand(bridge, "makina-config", "concurrency 2"))).toBe(
    "concurrency set to 2.",
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(2)
})

test("host_command with a wrong bridge token is unauthorized and runs nothing", async () => {
  const root = await repository(scratch)
  const refused = await bridgeCommand(
    engineBridge(root),
    "makina-config",
    "concurrency 5",
    "not-the-token",
  )
  expect(reasonOf(refused)).toBe("unauthorized")
  expect(await configFile(root)).toBeUndefined()
})

test("host_command arguments whose text is not a string are invalid-arguments", async () => {
  const root = await repository(scratch)
  const malformed = await routeCall(
    engineBridge(root),
    { tools: () => [], sessionId: undefined, signal: signal() },
    {
      name: BRIDGE_COMMAND_TOOL,
      args: { name: "makina", args: 5, token: BRIDGE_TEST_TOKEN },
      cancel: signal(),
    },
  )
  expect(malformed.isError).toBe(true)
  expect(parseHostCommandResult(parseToolPayload(malformed))).toMatchObject({
    ok: false,
    reason: "invalid-arguments",
  })
})

test("an over-long host_command argument text is refused naming the command and the limit", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  expect(await bridgeCommand(engineBridge(root), "makina-config", overLong)).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: makina /makina-config arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
})

test("an over-long host_command with a malformed name refuses without echoing the name", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  expect(await bridgeCommand(engineBridge(root), "Bad Name!", overLong)).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: makina command arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
})

test("an over-long host_command text is named as too long even with an extra key or an empty name", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  const context = { tools: () => [], sessionId: undefined, signal: signal() }
  const withExtraKey = await routeCall(engineBridge(root), context, {
    name: BRIDGE_COMMAND_TOOL,
    args: { name: "makina-config", args: overLong, token: BRIDGE_TEST_TOKEN, extra: 1 },
    cancel: signal(),
  })
  expect(parseHostCommandResult(parseToolPayload(withExtraKey))).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: makina /makina-config arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
  const emptyName = await routeCall(engineBridge(root), context, {
    name: BRIDGE_COMMAND_TOOL,
    args: { name: "", args: overLong, token: BRIDGE_TEST_TOKEN },
    cancel: signal(),
  })
  expect(parseHostCommandResult(parseToolPayload(emptyName))).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: makina command arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
  expect(await configFile(root)).toBeUndefined()
})

test("host_command for a name outside the catalog is refused as unknown-command", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await bridgeCommand(engineBridge(root), "makina-approve", ""))).toBe(
    "unknown-command",
  )
})

test("host_command for a malformed name is refused as unknown-command without echoing the name", async () => {
  const root = await repository(scratch)
  const refused = await bridgeCommand(engineBridge(root), "Bad Name!", "")
  expect(refused).toEqual({
    ok: false,
    reason: "unknown-command",
    message: "makina command name is malformed",
  })
  expect(await configFile(root)).toBeUndefined()
})

test("the mod registers every catalog command with Claude Code when the main session starts", async () => {
  const root = await repository(scratch)
  const { ctx, registered } = modContext(root, engineFor(engineBridge(root)))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  expect(registered).toEqual(CLAUDE_COMMAND_CATALOG.map((spec) => spec.name))
})

test("a mod command runs in the engine over the bridge and shows the engine's text", async () => {
  const root = await repository(scratch)
  const { ctx, calls } = modContext(root, engineFor(engineBridge(root)))
  expect(await commandRunHandler(captureMod(), "makina")(ctx, { args: "" })).toEqual({
    text: NO_PLANS_TEXT,
  })
  expect(calls).toEqual([BRIDGE_COMMAND_TOOL])
})

test("a mod command shows the engine's refusal, or a failure to reach it, as its text", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const refusing = modContext(root, engineFor(engineBridge(root, "wrong-token")))
  const refused = await commandRunHandler(hooks, "makina-config")(refusing.ctx, {
    args: "concurrency 4",
  })
  expect(refused.text).toBe(UNAUTHORIZED_MESSAGE)
  const unreachable = modContext(root, () => Promise.reject(new Error("engine is gone")))
  const failed = await commandRunHandler(hooks, "makina")(unreachable.ctx, { args: "" })
  expect(failed.text).toContain("/makina did not reach the engine: engine is gone")
  expect(await configFile(root)).toBeUndefined()
})

test("a confirmed /makina-stop that writes a marker aborts the latest turn, and an unconfirmed one does not", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-7" }, passThrough)
  const stop = commandRunHandler(hooks, "makina-stop")
  await withStateHome("phase4-mod-stop-", async () => {
    const control = await startApprovalControl(
      await repositoryRoot(root),
      new AbortController().signal,
    )
    try {
      expect((await stop(modFake.ctx, { args: "" })).text).toContain("plan approval")
      expect(modFake.aborts).toEqual([])
      expect((await stop(modFake.ctx, { args: CONFIRM_FLAG })).text).toContain(
        "stop requested for plan approval",
      )
    } finally {
      await control.dispose()
    }
  })
  expect(modFake.aborts).toEqual(["turn-7"])
})

test("a confirmed /makina-stop with nothing live aborts no turn", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-8" }, passThrough)
  const stop = commandRunHandler(hooks, "makina-stop")
  await withStateHome("phase4-mod-stop-empty-", async () => {
    expect(await stop(modFake.ctx, { args: CONFIRM_FLAG })).toEqual({ text: NOTHING_LIVE })
  })
  expect(modFake.aborts).toEqual([])
})

test("a confirmed /makina-stop whose every marker fails shows the failure and aborts no turn", async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-9" }, passThrough)
  const stop = commandRunHandler(hooks, "makina-stop")
  await withStateHome("phase4-mod-stop-failed-", async () => {
    const shown = await stop(modFake.ctx, { args: CONFIRM_FLAG })
    expect(shown.text).toContain(UNREADABLE_RUNS_LINE)
  })
  expect(modFake.aborts).toEqual([])
})

test("the mod denies a model-origin call to host_command, which no model turn may reach", async () => {
  const root = await repository(scratch)
  const { ctx } = modContext(root, engineFor(engineBridge(root)))
  const toolCall = captureMod().get("tool.call") as ToolCallHandler
  expect(
    await toolCall(ctx, { tool: pluginMcpToolName("makina", BRIDGE_COMMAND_TOOL) }, passThrough),
  ).toEqual({ deny: BRIDGE_DENY_MESSAGE })
})

test("a refusal that echoes control characters from the argument text prints them as spaces", async () => {
  const root = await repository(scratch)
  const result = await runHostCommand({ projectDir: root }, "makina", "\u001bzz\nfake line")
  expect(result).toEqual({
    ok: false,
    reason: "command-failed",
    message: '/makina did not run: unexpected argument " zz fake line"; usage: /makina [page]',
  })
})
