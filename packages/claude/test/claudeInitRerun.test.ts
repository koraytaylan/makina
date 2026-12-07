/**
 * A bare `/makina-init` in a session with a main chat, on a folder that already has settings: it asks
 * its questions again through the mod's dialogs, each offering what the settings say, and a rerun that
 * changes nothing keeps every setting. This is the path a person's Claude Code takes.
 */
import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { PLAN_ANSWER_REQUEST } from "../src/bridgeRequests.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { runInit } from "../src/initCommand.ts"
import { PLAN_QUESTIONS_REGISTRY_NAME } from "../src/planQuestions.ts"
import { bind, harness, unbindHarnessRuntime } from "./claudeSessionApiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-init-rerun-")
/** How often, and how many times, the test looks for the next question. */
const POLL_MS = 5
const POLL_ATTEMPTS = 400

/** Jira, delivered locally, with a comment, a state name and a query a rerun must keep. */
const SETTINGS = [
  "[jira]",
  'site = "https://example.atlassian.net" # the company site',
  'email_env = "MAKINA_RERUN_UNSET_EMAIL"',
  'token_env = "MAKINA_RERUN_UNSET_TOKEN"',
  "",
  "[source]",
  'kind = "jira"',
  'approve = "manual"',
  'jql = "project = ABC"',
  'started = "In Progress"',
  "",
].join("\n")

/** The question each dialog is answered with, by its header, in the order they are asked. */
const PICKS: readonly (readonly [string, string])[] = [
  ["Setup", "Nothing, just check them"],
  ["Check", "Save them anyway, I will fix it"],
]

/** Whether the engine has published its `index`th question set within the poll budget. */
function waitForSet(h: { published: readonly unknown[] }, index: number): Promise<boolean> {
  return pollUntil(() => h.published.length > index, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_MS,
  })
}

afterEach(() => {
  unbindHarnessRuntime()
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  delete host[registryKey(PLAN_QUESTIONS_REGISTRY_NAME)]
})

test("a bare /makina-init on a set-up folder asks again, first which part to change, and keeps the settings", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await Bun.write(join(root, ".makina/factory.toml"), SETTINGS)
  const h = await harness(scratch)
  bind(h)
  const finished = runInit("", { projectDir: root, sessionId: "main" })
  // Answer each question set as a person would: "Setup" says to change nothing, and the check that
  // follows fails (its token variable is not set), so save the settings anyway.
  await forEachSequentially(PICKS, async ([header, pick], index) => {
    expect(await waitForSet(h, index)).toBe(true)
    const payload = h.published[index]
    if (payload?.kind !== "question") {
      throw new Error("a question set was expected")
    }
    const [question] = payload.questions
    expect(question?.header).toBe(header)
    const choice = question?.options.find((option) => option.startsWith(pick))
    expect(choice).toBeDefined()
    await runHostCommand(
      { projectDir: "/" },
      MOD_REQUEST_COMMAND_NAME,
      `${PLAN_ANSWER_REQUEST} ${payload.id} ${JSON.stringify([choice])}`,
    )
  })
  const report = await within(finished, "the init report")
  expect(report).toContain("Check failed")
  // Init saves the branch it is on as the base branch; every other line is as it was written.
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toEndWith(SETTINGS)
})
