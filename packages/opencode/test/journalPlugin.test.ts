/** What a loaded plugin instance journals, and how its load keeps its repository's journals within their size. */
import { expect, test } from "bun:test"
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises"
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
const OVER_ONE_MEGABYTE = 1_100_000
/** Longer than the day a written journal is protected for. */
const IDLE_MS = 172_800_000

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

test("a load removes its repository's journals past the size its settings allow, and logs settings it cannot use", async () => {
  const root = await repositories()
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  const settings = join(root, ".makina", "factory.toml")
  await withStateHome("journal-plugin-state-", async () => {
    const old = join(journalRoot(), repoKey(root), "old")
    await mkdir(old, { recursive: true })
    const file = join(old, "events.0001.jsonl")
    await writeFile(file, "x".repeat(OVER_ONE_MEGABYTE))
    const when = new Date(Date.now() - IDLE_MS)
    await utimes(file, when, when)
    await utimes(old, when, when)
    const logged: string[] = []
    const load = async (megabytes: number) => {
      await writeFile(settings, `[journal]\nmax_megabytes = ${megabytes}\n`)
      const { host } = makinaHost(neutralView({}), root)
      const unload = await startMakina(
        { ...host, resumesSavedRuns: false },
        { log: (message) => logged.push(message) },
      )
      await unload()
    }
    await load(0)
    expect(await readdir(join(journalRoot(), repoKey(root)))).toContain("old")
    expect(logged.join("\n")).toContain(
      "could not remove old journals: factory.toml: journal.max_megabytes",
    )
    await load(1)
    expect(await readdir(join(journalRoot(), repoKey(root)))).not.toContain("old")
  })
})
