import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { INIT_MOVE_UNAVAILABLE_REFUSAL } from "@makina/core/pluginCommands.ts"
import { NOTICE_FRAME } from "@makina/core/sessionActivity.ts"
import { cleanUpPluginFixture, fixture, initCommandFixture, root } from "./pluginTestHarness.ts"

afterEach(cleanUpPluginFixture)

/** The displayed text of each synthetic notice, in delivery order. */
function described(notices: Record<string, unknown>[]): string[] {
  return notices.map((notice) => String(notice.description))
}

test("init command uses the raw non-Git session directory, moves it, and reports errors", async () => {
  const { command, prompts, notices, moves, dispose } = await initCommandFixture()
  try {
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: `/${INIT_COMMAND_TEXT.name} new project` },
      delivery: "queue",
    } as never)
    expect(await readFile(join(root, "new project/docs/plans/README.md"), "utf8")).toContain(
      "Makina plans",
    )
    // Reports and refusals alike are notices: none of them admits a model turn.
    expect(notices[0]).toMatchObject({ delivery: "steer", resume: false })
    expect(String(notices[0]?.text)).toStartWith(NOTICE_FRAME)
    expect(described(notices).join("\n")).toContain("Makina initialized")
    expect(moves[0]).toEqual({
      [SESSION_ID_FIELD]: "test",
      directory: join(root, "new project"),
      delivery: "steer",
    })
    expect(described(notices).join("\n")).toContain("Current session moved")
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: ".git" },
      delivery: "steer",
    } as never)
    expect(described(notices).at(-1)).toContain("Makina initialization failed")
    expect(moves).toHaveLength(1)
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: "" },
      delivery: "steer",
    } as never)
    expect(described(notices).at(-1)).toContain("Makina initialized")
    expect(prompts).toEqual([])
  } finally {
    await dispose()
  }
})

test("init moves the same session to absolute and session-relative paths", async () => {
  const { command, notices, moves, dispose } = await initCommandFixture()
  try {
    const target = join(root, "absolute", "project")
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: target },
      delivery: "steer",
    } as never)
    expect(moves[0]?.directory).toBe(target)
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: "../sibling project" },
      delivery: "steer",
    } as never)
    expect(moves[1]?.directory).toBe(join(root, "absolute", "sibling project"))
    expect(described(notices).at(-1)).toContain("Current session moved")
  } finally {
    await dispose()
  }
})

test("init awaits deferred host movement without falsely reporting the stale metadata", async () => {
  const { command, notices, moves, dispose, events } = await initCommandFixture("delayed")
  try {
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: "project" },
      delivery: "steer",
    } as never)
    expect(moves).toHaveLength(1)
    expect(described(notices).join("\n")).toContain(
      `Current session moved to ${join(root, "project")}`,
    )
    expect(described(notices).join("\n")).not.toContain("failed")
    expect(events.active()).toBe(0)
  } finally {
    await dispose()
  }
})

test.each(["failure", "stale", "missing"] as const)(
  "init reports unsuccessful session movement: %s",
  async (mode) => {
    const { command, prompts, notices, dispose } = await initCommandFixture(mode)
    // The committed scaffold stands, so the notice keeps its report and names the move blocker.
    const committed = (): void => {
      expect(described(notices).join("\n")).toContain(
        `Makina initialized in ${join(root, "project")}`,
      )
      expect(described(notices).join("\n")).toContain("Blocker: repository initialized")
      expect(described(notices).join("\n")).toContain("session move failed")
      expect(described(notices).join("\n")).not.toContain("Makina initialization failed")
    }
    const checks = {
      failure: committed,
      stale: committed,
      missing: async (): Promise<void> => {
        expect(described(notices)).toEqual([
          `Makina initialization failed: ${INIT_MOVE_UNAVAILABLE_REFUSAL}`,
        ])
        await expect(readFile(join(root, "project/docs/plans/README.md"))).rejects.toThrow()
      },
    }
    try {
      await command.execute({
        [SESSION_ID_FIELD]: "test",
        prompt: { text: "project" },
        delivery: "steer",
      } as never)
      expect(prompts).toEqual([])
      expect(described(notices).join("\n")).not.toContain("Current session moved")
      await checks[mode]()
    } finally {
      await dispose()
    }
  },
)

test("an unreadable existing config is refused as tool content, never read as defaults", async () => {
  const config = await fixture()
  await mkdir(join(root, ".makina/factory.toml"), { recursive: true })
  await writeFile(join(root, ".makina/factory.toml/keep"), "user data")
  const results = await Promise.all(
    [
      { action: "get", root },
      { action: "set", root, values: { concurrency: 2 } },
    ].map(async (input) => JSON.parse((await config(input)).content) as Record<string, unknown>),
  )
  for (const result of results) {
    expect(result.ok).toBe(false)
    expect(String(result.error)).toContain("refused: cannot read")
    expect(result).not.toHaveProperty("config")
  }
  expect(await readFile(join(root, ".makina/factory.toml/keep"), "utf8")).toBe("user data")
})

test("init command takes the answers the TUI wizard sends as flags and commits nothing for a tracker", async () => {
  const { command, notices, dispose } = await initCommandFixture()
  try {
    const flags = [
      "--source jira",
      "--approve manual",
      '--site "https://example.atlassian.net"',
      '--email-env "JIRA_EMAIL"',
      '--token-env "JIRA_TOKEN"',
      '--jql "project = ABC"',
      "--skip-check",
    ].join(" ")
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: `/${INIT_COMMAND_TEXT.name} tracker project ${flags}` },
      delivery: "steer",
    } as never)
    expect(described(notices).join("\n")).toContain("nothing committed")
    expect(await readFile(join(root, "tracker project/.makina/factory.toml"), "utf8")).toContain(
      "example.atlassian.net",
    )
    await command.execute({
      [SESSION_ID_FIELD]: "test",
      prompt: { text: `/${INIT_COMMAND_TEXT.name} --sauce jira` },
      delivery: "steer",
    } as never)
    expect(described(notices).at(-1)).toContain("unknown flag --sauce")
  } finally {
    await dispose()
  }
})
