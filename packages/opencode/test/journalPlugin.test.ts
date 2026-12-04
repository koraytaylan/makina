/** What a loaded plugin instance journals: its opening facts, each tool call with what came back, and its unload. */
import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { journalRoot } from "@makina/core/journalOpen.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { repoKey } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { journalEntries } from "@makina/core/test/journalFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { makinaHost } from "./pluginHooks.ts"

const repositories = scratchDirectories("journal-plugin-")
const TOOL = "validate_plan"

test("a loaded instance journals what it opened on, each tool call and its result, and its unload", async () => {
  const root = await repositories()
  await initTestRepository(root)
  await withStateHome("journal-plugin-state-", async () => {
    const native = { get: () => Promise.resolve({ location: { directory: root } }) }
    const { host, tools } = makinaHost(neutralView(native), root)
    const unload = await startMakina({ ...host, resumesSavedRuns: false })
    const tool = tools.get(TOOL)
    await tool?.execute(
      { plan: "docs/plans/0001-absent" },
      { [SESSION_ID_FIELD]: "chat", signal: new AbortController().signal },
    )
    await unload()
    const repository = join(journalRoot(), repoKey(root))
    const [journal, ...others] = await readdir(repository)
    expect(others).toEqual([])
    const entries = await journalEntries(join(repository, journal ?? ""))
    expect(entries[0]).toMatchObject({ type: "journal", directory: root })
    expect(entries.find((entry) => entry.type === "tool.call")).toMatchObject({
      name: TOOL,
      request: { input: { plan: "docs/plans/0001-absent" }, session: "chat" },
    })
    expect(entries.find((entry) => entry.type === "tool.result")).toMatchObject({ name: TOOL })
    expect(entries.at(-1)).toMatchObject({ type: "unload" })
  })
})
