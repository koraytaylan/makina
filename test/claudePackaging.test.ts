import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { MAKINA_TOOL_CALL_TIMEOUT_MS } from "@makina/claude/roleSettings.ts"
import { PLUGIN_ROOT } from "@makina/claude/server.ts"
import type { Json } from "@makina/claude/test/claudeMcpHarness.ts"
import { GUARD_PLUGIN_FOLDER } from "@makina/cli/claudeSettings.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"

const GUARD_MANIFEST = `${GUARD_PLUGIN_FOLDER}/.claude-plugin/plugin.json`
const GUARD_HOOKS = `${GUARD_PLUGIN_FOLDER}/hooks/hooks.json`
const PACKAGING_FILES = [
  ".claude-plugin/plugin.json",
  "hooks/hooks.json",
  GUARD_MANIFEST,
  GUARD_HOOKS,
]
/** The mod's module graph, from its hooks entry: every file Bun reports as bundled into it. */
const MOD_ENTRY = "packages/claude/src/register.ts"
const MOD_GRAPH_FILES = [
  "packages/claude-guard/hooks/guardSupport.ts",
  "packages/claude/src/bandModel.ts",
  "packages/claude/src/bridgeGuards.ts",
  "packages/claude/src/bridgeProtocol.ts",
  "packages/claude/src/bridgeReplies.ts",
  "packages/claude/src/bridgeRequests.ts",
  "packages/claude/src/commandCatalog.ts",
  "packages/claude/src/commandConfirm.ts",
  "packages/claude/src/dashboardPaneView.tsx",
  "packages/claude/src/mcpToolNames.ts",
  "packages/claude/src/modAnswers.ts",
  "packages/claude/src/modAttach.ts",
  "packages/claude/src/modAttachScheduler.ts",
  "packages/claude/src/modCommands.ts",
  "packages/claude/src/modDelivery.ts",
  "packages/claude/src/modFacts.ts",
  "packages/claude/src/modPane.ts",
  "packages/claude/src/modPaneDocs.ts",
  "packages/claude/src/modPaneLog.ts",
  "packages/claude/src/modPaneNow.ts",
  "packages/claude/src/modPaneOpen.ts",
  "packages/claude/src/modPanePages.ts",
  "packages/claude/src/modPanePlans.ts",
  "packages/claude/src/modPaneRead.ts",
  "packages/claude/src/modPaneRender.ts",
  "packages/claude/src/modPlanActions.ts",
  "packages/claude/src/modQuestions.ts",
  "packages/claude/src/modRoleTurns.ts",
  "packages/claude/src/modRoles.ts",
  "packages/claude/src/modSettings.ts",
  "packages/claude/src/modSummary.ts",
  "packages/claude/src/modSupport.ts",
  "packages/claude/src/paneDetailPlan.ts",
  "packages/claude/src/paneDetailTask.ts",
  "packages/claude/src/paneDetailView.tsx",
  "packages/claude/src/paneDraw.ts",
  "packages/claude/src/paneFields.ts",
  "packages/claude/src/paneModel.ts",
  "packages/claude/src/paneNowAssemble.ts",
  "packages/claude/src/paneNowBlock.tsx",
  "packages/claude/src/paneNowButtons.tsx",
  "packages/claude/src/paneNowCard.tsx",
  "packages/claude/src/paneNowDraw.ts",
  "packages/claude/src/paneNowModel.ts",
  "packages/claude/src/paneNowRows.tsx",
  "packages/claude/src/paneNowShapes.ts",
  "packages/claude/src/paneNowView.tsx",
  "packages/claude/src/paneNowWords.ts",
  "packages/claude/src/panePlanDocModel.ts",
  "packages/claude/src/panePlanDocView.tsx",
  "packages/claude/src/panePlanDraw.ts",
  "packages/claude/src/panePlanModel.ts",
  "packages/claude/src/panePlansView.tsx",
  "packages/claude/src/paneQueueView.tsx",
  "packages/claude/src/paneSectionView.tsx",
  "packages/claude/src/paneShape.ts",
  "packages/claude/src/paneTaskLogModel.ts",
  "packages/claude/src/progressBandHook.ts",
  "packages/claude/src/progressBandView.tsx",
  "packages/claude/src/register.ts",
  "packages/claude/src/roleContract.ts",
  "packages/claude/src/roleWire.ts",
  "packages/claude/src/roleWireAnswers.ts",
  "packages/claude/src/roleWireEvents.ts",
  "packages/claude/src/sessionModel.ts",
  "packages/claude/src/settingsPane.ts",
  "packages/claude/src/settingsPaneView.tsx",
  "packages/claude/src/settledIds.ts",
  "packages/core/src/approvalWording.ts",
  "packages/core/src/backoff.ts",
  "packages/core/src/commandText.ts",
  "packages/core/src/displayWidth.ts",
  "packages/core/src/errorMessage.ts",
  "packages/core/src/excerpt.ts",
  "packages/core/src/externalKeys.ts",
  "packages/core/src/hostRegistry.ts",
  "packages/core/src/journalRedaction.ts",
  "packages/core/src/jsonSpans.ts",
  "packages/core/src/modelPicker.ts",
  "packages/core/src/noop.ts",
  "packages/core/src/nowAction.ts",
  "packages/core/src/nowViewBounds.ts",
  "packages/core/src/nowViewOpen.ts",
  "packages/core/src/nowViewText.ts",
  "packages/core/src/patterns.ts",
  "packages/core/src/permissions.ts",
  "packages/core/src/planningQuestion.ts",
  "packages/core/src/record.ts",
  "packages/core/src/runTaskView.ts",
  "packages/core/src/sequential.ts",
  "packages/core/src/taskLog.ts",
  "packages/core/src/tokenUsage.ts",
  "packages/core/src/types.ts",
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
  for (const [input, meta] of Object.entries(result.metafile.inputs)) {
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
        args: [`${PLUGIN_ROOT_VARIABLE}/packages/claude/src/relay.ts`],
        timeout: MAKINA_TOOL_CALL_TIMEOUT_MS,
      },
    },
  })
})

test("the relay the manifest runs, the server it starts and the attach process the mod starts exist on disk", async () => {
  const entries = ["relay.ts", "server.ts", "attach.ts"]
  const present = await Promise.all(
    entries.map((entry) => Bun.file(join(PLUGIN_ROOT, "packages/claude/src", entry)).exists()),
  )
  expect(present).toEqual(entries.map(() => true))
})

test("no project MCP configuration sits at the plugin root, where a session in this checkout would load it", async () => {
  expect(await Bun.file(join(PLUGIN_ROOT, ".mcp.json")).exists()).toBe(false)
})

test("the hooks manifest points at the mod module, which exists on disk", async () => {
  const manifest = await packagingJson("hooks/hooks.json")
  expect(manifest).toEqual({ modules: ["../packages/claude/src/register.ts"] })
  const [module] = manifest.modules as string[]
  expect(await Bun.file(join(PLUGIN_ROOT, "hooks", module ?? "")).exists()).toBe(true)
  expect(await Bun.file(join(PLUGIN_ROOT, MOD_ENTRY)).exists()).toBe(true)
})

test("no packaging JSON carries a version key at any depth", async () => {
  const documents = await Promise.all(PACKAGING_FILES.map(packagingJson))
  expect(documents.flatMap(keysDeep)).not.toContain("version")
})

test("the mod's module graph reaches only the mod, the wire contract, the permission names, the pure text helpers and the model picker constants, with no package imports", async () => {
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
  const graph = await modGraph(`${folder}hooks/guardRegister.ts`)
  expect(graph.external).toEqual([])
  expect(graph.files.filter((file) => !file.startsWith(folder))).toEqual([])
  expect(graph.files).toEqual([`${folder}hooks/guardRegister.ts`, `${folder}hooks/guardSupport.ts`])
})
