import { expect, spyOn, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CHECKPOINT_FILE, runLockPath, slugDir } from "@makina/core/checkpoint.ts"
import {
  CONFIG_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  PRODUCT_NAME,
  SUMMARY_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { loadFactoryConfig } from "@makina/core/config.ts"
import { planDirPath, planStatusPath, taskPacketRelPath } from "@makina/core/planPaths.ts"
import { editRunCheckpoint } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { BRIDGE_CALL_NAMES, BRIDGE_COMMAND_CALL, MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { parseHostCommandResult } from "../src/bridgeReplies.ts"
import { createCallAdmission } from "../src/callAdmission.ts"
import { commandLabel } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { mcpTextResult } from "../src/contract.ts"
import { NO_PLANS_TEXT } from "../src/dashboardSummary.ts"
import { MAX_TRANSCRIPT_LINE_CHARACTERS } from "../src/modSupport.ts"
import { createRoleCredentials } from "../src/roleRegistry.ts"
import { bridgeCall, serverRouter } from "../src/toolRouter.ts"
import {
  bridgeCommand,
  captureMod,
  commandRunHandler,
  configFile,
  engineBridge,
  inSession,
  modContext,
  reasonOf,
  repository,
  textOf,
} from "./claudeBridgeHarness.ts"
import { coreHost, engineConfig } from "./claudeLifecycleFixtures.ts"
import { startIntegratingRun } from "./claudeLiveRunFixture.ts"
import { signal } from "./claudeMcpHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-host-command-")

test("host_command runs a command through the bridge and returns its text", async () => {
  const root = await repository(scratch)
  const bridge = engineBridge(root)
  expect(textOf(await bridgeCommand(bridge, SUMMARY_COMMAND_NAME, ""))).toBe(NO_PLANS_TEXT)
  expect(textOf(await bridgeCommand(bridge, CONFIG_COMMAND_NAME, "concurrency 2"))).toBe(
    "concurrency set to 2.",
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(2)
})

test("host_command arguments whose text is not a string are invalid-arguments", async () => {
  const root = await repository(scratch)
  const malformed = await bridgeCall(
    { bridge: engineBridge(root), admission: createCallAdmission() },
    BRIDGE_COMMAND_CALL,
    { name: SUMMARY_COMMAND_NAME, args: 5 },
  )
  expect(parseHostCommandResult(malformed)).toMatchObject({
    ok: false,
    reason: "invalid-arguments",
  })
})

test("a host_command argument text longer than a whole bridge payload reaches its command", async () => {
  const root = await repository(scratch)
  const padded = `concurrency 2${" ".repeat(MAX_PAYLOAD_BYTES)}`
  expect(textOf(await bridgeCommand(engineBridge(root), CONFIG_COMMAND_NAME, padded))).toBe(
    "concurrency set to 2.",
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(2)
})

/** The rows a captured mod wrote on the transcript, in order. */
function transcriptRows(logs: readonly { readonly text: string; readonly to: string }[]): string[] {
  return logs.filter((entry) => entry.to === "transcript").map((entry) => entry.text)
}

test("a command's whole argument text is written on the transcript, a long line continued on further rows", async () => {
  const root = await repository(scratch)
  const longLine = "y".repeat(MAX_TRANSCRIPT_LINE_CHARACTERS + 1)
  await inSession(root, false, async ({ hooks, fake }) => {
    await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, {
      args: `first line\n\n${longLine}`,
    })
    const rows = transcriptRows(fake.logs)
    expect(rows).toEqual([
      `${commandLabel(CONFIG_COMMAND_NAME)} first line`,
      longLine.slice(0, -1),
      "y",
    ])
    expect(rows.every((row) => row.length <= MAX_TRANSCRIPT_LINE_CHARACTERS)).toBe(true)
  })
})

test("a command's text is on the transcript even when the engine cannot be reached and the command is refused", async () => {
  const root = await repository(scratch)
  const { ctx, logs } = modContext(root, () => Promise.reject(new Error("engine gone")))
  const objective = "x".repeat(MAX_PAYLOAD_BYTES)
  await commandRunHandler(captureMod(), PLAN_COMMAND_NAME)(ctx, { args: objective })
  expect(transcriptRows(logs).join("")).toBe(`${commandLabel(PLAN_COMMAND_NAME)} ${objective}`)
})

test("a bare command writes nothing on the transcript", async () => {
  const root = await repository(scratch)
  await inSession(root, false, async ({ hooks, fake }) => {
    await commandRunHandler(hooks, SUMMARY_COMMAND_NAME)(fake.ctx, { args: "  " })
    expect(transcriptRows(fake.logs)).toEqual([])
  })
})

test("host_command for a name outside the catalog is refused as unknown-command", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await bridgeCommand(engineBridge(root), "makina-not-a-command", ""))).toBe(
    "unknown-command",
  )
})

test("host_command for a malformed name is refused as unknown-command without echoing the name", async () => {
  const root = await repository(scratch)
  const refused = await bridgeCommand(engineBridge(root), "Bad Name!", "")
  expect(refused).toEqual({
    ok: false,
    reason: "unknown-command",
    message: `${PRODUCT_NAME} command name is malformed`,
  })
  expect(await configFile(root)).toBeUndefined()
})

test("host_command is no MCP tool, so no model turn may reach it: the engine neither lists it nor runs it", async () => {
  const root = await repository(scratch)
  const config = engineConfig(root)
  const router = serverRouter(
    {
      config,
      parts: coreHost([])(config),
      bridge: engineBridge(root),
      admission: createCallAdmission(),
      roles: createRoleCredentials(),
    },
    signal(),
  )
  const listed = router.list().map((tool) => tool.name)
  expect(BRIDGE_CALL_NAMES.filter((name) => listed.includes(name))).toEqual([])
  const outcome = await router.call(
    BRIDGE_COMMAND_CALL,
    { name: CONFIG_COMMAND_NAME, args: "concurrency 5" },
    signal(),
  )
  expect(outcome).toEqual(mcpTextResult(`unknown tool ${BRIDGE_COMMAND_CALL}`, true))
  expect(await configFile(root)).toBeUndefined()
})

test("a refusal that echoes control characters from the argument text prints them as spaces", async () => {
  const root = await repository(scratch)
  const result = await runHostCommand(
    { projectDir: root },
    SUMMARY_COMMAND_NAME,
    "\u001bzz\nfake line",
  )
  expect(result).toEqual({
    ok: false,
    reason: "command-failed",
    message: `${commandLabel(SUMMARY_COMMAND_NAME)} did not run: unexpected argument " zz fake line"; usage: /${SUMMARY_COMMAND_NAME} [page]`,
  })
})

test("a successful reply keeps its line breaks and shows control characters in plan titles as spaces", async () => {
  const root = await repository(scratch)
  const plan = join(root, "docs", "plans", "0001-plan")
  await mkdir(join(plan, "tasks"), { recursive: true })
  await writeFile(
    join(plan, "STATUS.md"),
    "# Plan 0001 \u2014 a\u001b[0mb\n- **Status:** Pending.\n- **Progress:** 0/1 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(plan, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(plan, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
  )
  const reply = await runHostCommand({ projectDir: root }, SUMMARY_COMMAND_NAME, "")
  if (!reply.ok) {
    throw new Error(`the summary was refused: ${reply.message}`)
  }
  const lines = reply.text.split("\n")
  expect(lines).toEqual([
    "idle; 1 plan.",
    "Nothing is running.",
    "The watch is off.",
    "a [0mb",
    "  → /makina-implement 0001-plan",
    "0001-plan (a [0mb): Pending; run not started; progress 0/1 tasks",
  ])
})

test("the text summary skips idle packets and nested documents while counting live and landed tasks", async () => {
  const root = await repository(scratch)
  const live = "0001-live"
  const landed = "0002-landed"
  const idle = "0003-idle"
  await startIntegratingRun(root, live)
  await startIntegratingRun(root, landed)
  await editRunCheckpoint(slugDir(root, landed), (checkpoint) => {
    checkpoint.phase = "landed"
  })
  await rm(runLockPath(root, landed))
  const idlePlan = planDirPath(root, idle)
  const idlePacket = join(idlePlan, taskPacketRelPath("0101-widget"))
  const notes = join(planDirPath(root, live), "notes")
  const note = join(notes, "context.md")
  await mkdir(notes)
  await mkdir(dirname(idlePacket), { recursive: true })
  await writeFile(planStatusPath(idlePlan), "# Plan 0003 — Idle\n- **Progress:** 0/1 tasks.\n")
  await writeFile(idlePacket, "---\nid: widget\nstatus: todo\n---\n")
  await writeFile(note, "# Extra context\n")
  const reads = spyOn(await import("node:fs/promises"), "readFile")
  try {
    const reply = textOf(await runHostCommand({ projectDir: root }, SUMMARY_COMMAND_NAME, ""))
    const paths = reads.mock.calls.map(([path]) => String(path))
    expect(reply).toContain(`${live}; run running; progress 1/1 tasks`)
    expect(reply).toContain(`${landed}: —; run complete; progress 1/1 tasks`)
    expect(reply).toContain(`${idle} (Idle): —; run not started; progress 0/1 tasks`)
    expect(paths).not.toContain(idlePacket)
    expect(paths).not.toContain(note)
  } finally {
    reads.mockRestore()
  }
})

test("the text summary names an unreadable checkpoint on the plan it belongs to", async () => {
  const root = await repository(scratch)
  const slug = "0001-broken"
  await startIntegratingRun(root, slug)
  await rm(runLockPath(root, slug))
  await writeFile(join(slugDir(root, slug), CHECKPOINT_FILE), "malformed")
  const reply = textOf(await runHostCommand({ projectDir: root }, SUMMARY_COMMAND_NAME, ""))
  expect(reply).toContain(
    `${slug}: —; run unreadable; progress —; unreadable state: the checkpoint is invalid`,
  )
})
