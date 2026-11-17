import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { GUARD_PLUGIN_FOLDER } from "../scripts/claudeSettings.ts"
import { MAKINA_TOOL_CALL_TIMEOUT_MS } from "../src/claude/roleSettings.ts"
import { PLUGIN_ROOT } from "../src/claude/server.ts"
import { compareCodeUnits } from "../src/compare.ts"
import type { Json } from "./claudeMcpHarness.ts"

const GUARD_MANIFEST = `${GUARD_PLUGIN_FOLDER}/.claude-plugin/plugin.json`
const GUARD_HOOKS = `${GUARD_PLUGIN_FOLDER}/hooks/hooks.json`
const PACKAGING_FILES = [
  ".claude-plugin/plugin.json",
  "hooks/hooks.json",
  GUARD_MANIFEST,
  GUARD_HOOKS,
]
/** The mod's module graph, from its hooks entry: every file Bun reports as bundled into it. */
const MOD_ENTRY = "src/claude/register.ts"
const MOD_GRAPH_FILES = [
  "src/approvalWording.ts",
  "src/backoff.ts",
  "src/claude/applyFailure.ts",
  "src/claude/bandModel.ts",
  "src/claude/bridgeGuards.ts",
  "src/claude/bridgePoll.ts",
  "src/claude/bridgeProtocol.ts",
  "src/claude/bridgeReplies.ts",
  "src/claude/bridgeRequests.ts",
  "src/claude/commandCatalog.ts",
  "src/claude/commandConfirm.ts",
  "src/claude/dashboardPaneView.tsx",
  "src/claude/malformedPollReply.ts",
  "src/claude/mcpToolNames.ts",
  "src/claude/modLoop.ts",
  "src/claude/modBridge.ts",
  "src/claude/modCommands.ts",
  "src/claude/modFacts.ts",
  "src/claude/modLoopDelivery.ts",
  "src/claude/modPane.ts",
  "src/claude/modPaneLog.ts",
  "src/claude/modPaneRead.ts",
  "src/claude/modPaneRender.ts",
  "src/claude/modPanePlans.ts",
  "src/claude/modPlanActions.ts",
  "src/claude/modQuestions.ts",
  "src/claude/modRoles.ts",
  "src/claude/modRoleTurns.ts",
  "src/claude/modSummary.ts",
  "src/claude/modSettings.ts",
  "src/claude/modStatus.ts",
  "src/claude/modSupport.ts",
  "src/claude/paneDetailView.tsx",
  "src/claude/paneDraw.ts",
  "src/claude/paneFields.ts",
  "src/claude/paneLog.ts",
  "src/claude/paneModel.ts",
  "src/claude/panePlanDraw.ts",
  "src/claude/panePlanModel.ts",
  "src/claude/panePlansView.tsx",
  "src/claude/paneRetryView.tsx",
  "src/claude/paneSectionView.tsx",
  "src/claude/paneTaskLogModel.ts",
  "src/claude/progressBandHook.ts",
  "src/claude/progressBandView.tsx",
  "src/claude/register.ts",
  "src/claude/roleContract.ts",
  "src/claude/roleWire.ts",
  "src/claude/roleWireAnswers.ts",
  "src/claude/roleWireEvents.ts",
  "src/claude/sessionModel.ts",
  "src/claude/settingsPane.ts",
  "src/claude/settingsPaneView.tsx",
  "src/claude/unreadableReply.ts",
  "src/commandText.ts",
  "src/errorMessage.ts",
  "src/excerpt.ts",
  "src/externalKeys.ts",
  "src/hostRegistry.ts",
  "src/jsonSpans.ts",
  "src/modelPicker.ts",
  "src/noop.ts",
  "src/permissions.ts",
  "src/planningQuestion.ts",
  "src/record.ts",
  "src/runTaskView.ts",
  "src/sequential.ts",
  "src/taskLog.ts",
  "src/types.ts",
]
const PLUGIN_ROOT_VARIABLE = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("")

async function packagingJson(file: string): Promise<Json> {
  return JSON.parse(await readFile(join(PLUGIN_ROOT, file), "utf8"))
}

/** Every key at every depth of a parsed JSON value. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysDeep)
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)])
  }
  return []
}

/**
 * The module graph of the mod as Bun resolves it: the repository-relative input files and
 * the import specifiers Bun could not resolve to a file (packages and built-ins).
 */
async function modGraph(
  entry = MOD_ENTRY,
  folder = "src/",
): Promise<{ readonly files: string[]; readonly external: string[] }> {
  const result = await Bun.build({
    entrypoints: [join(PLUGIN_ROOT, entry)],
    target: "bun",
    metafile: true,
  })
  if (!result.success || result.metafile === undefined) {
    throw new Error("the mod module graph did not build")
  }
  const files: string[] = []
  const external: string[] = []
  const modInputs = Object.entries(result.metafile.inputs).filter(([input]) =>
    input.startsWith(folder),
  )
  for (const [input, meta] of modInputs) {
    files.push(input)
    const packageImports = meta.imports.filter((imported) => imported.external === true)
    external.push(...packageImports.map((imported) => imported.path))
  }
  return { files: files.sort(compareCodeUnits), external }
}

test("the plugin manifest names the plugin, declares its MCP server and carries no version", async () => {
  expect(await packagingJson(".claude-plugin/plugin.json")).toEqual({
    name: "makina",
    mcpServers: {
      makina: {
        command: "bun",
        args: [`${PLUGIN_ROOT_VARIABLE}/src/claude/server.ts`],
        timeout: MAKINA_TOOL_CALL_TIMEOUT_MS,
      },
    },
  })
})

test("no project MCP configuration sits at the plugin root, where a session in this checkout would load it", async () => {
  expect(await Bun.file(join(PLUGIN_ROOT, ".mcp.json")).exists()).toBe(false)
})

test("the hooks manifest points at the mod module, which exists on disk", async () => {
  const manifest = await packagingJson("hooks/hooks.json")
  expect(manifest).toEqual({ modules: ["../src/claude/register.ts"] })
  const [module] = manifest.modules as string[]
  expect(await Bun.file(join(PLUGIN_ROOT, "hooks", module ?? "")).exists()).toBe(true)
  expect(await Bun.file(join(PLUGIN_ROOT, MOD_ENTRY)).exists()).toBe(true)
})

test("no packaging JSON carries a version key at any depth", async () => {
  const documents = await Promise.all(PACKAGING_FILES.map(packagingJson))
  expect(documents.flatMap(keysDeep)).not.toContain("version")
})

test("the mod's module graph reaches only the mod, the wire contract, the permission names, the pure text helpers, the model picker constants and the planning question bounds, with no package imports", async () => {
  const graph = await modGraph()
  expect(graph.external).toEqual([])
  expect(graph.files).toEqual([...MOD_GRAPH_FILES].sort(compareCodeUnits))
})

test("the guard plugin is named apart from the mod, loads its own module and carries no MCP server", async () => {
  expect(await packagingJson(GUARD_MANIFEST)).toEqual({ name: "makina-guard" })
  const manifest = await packagingJson(GUARD_HOOKS)
  expect(manifest).toEqual({ modules: ["./guardRegister.ts"] })
  const [module] = manifest.modules as string[]
  expect(
    await Bun.file(join(PLUGIN_ROOT, GUARD_PLUGIN_FOLDER, "hooks", module ?? "")).exists(),
  ).toBe(true)
})

test("the guard's module graph stays inside its plugin folder, since Claude Code refuses anything else", async () => {
  const folder = `${GUARD_PLUGIN_FOLDER}/`
  const graph = await modGraph(`${folder}hooks/guardRegister.ts`, "")
  expect(graph.external).toEqual([])
  expect(graph.files.filter((file) => !file.startsWith(folder))).toEqual([])
  expect(graph.files).toEqual([`${folder}hooks/guardRegister.ts`, `${folder}hooks/guardSupport.ts`])
})
