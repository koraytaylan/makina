/** Auto mode and a plan in review: never started or resumed, and always named as unfinished. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { autoImplementTargets } from "@makina/core/pluginAutoImplement.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** The slug of the plan the fixture repository holds, put in review. */
const REVIEW_SLUG = "0001-result"
/** A plan beside it whose packet cannot be read, so its start is refused at once. */
const BROKEN_SLUG = "0002-broken"
const URL = "https://github.com/owner/name/pull/7"
/** Hex digits of a full SHA-1 object id. */
const SHA1_HEX_LENGTH = 40

/** Puts the fixture plan's saved run in review, its request awaiting a merge. */
async function reviewRun(): Promise<void> {
  await saveCheckpoint(root, {
    slug: REVIEW_SLUG,
    planDir: `docs/plans/${REVIEW_SLUG}`,
    baseBranch: "main",
    base: await revParse(root, "HEAD"),
    phase: "review",
    planBranch: `plan/${REVIEW_SLUG}`,
    integrationWorktree: join(root, ".makina/factory", REVIEW_SLUG, "integration"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    delivery: {
      forge: "github",
      number: 7,
      url: URL,
      branch: `plan/${REVIEW_SLUG}`,
      head: "a".repeat(SHA1_HEX_LENGTH),
      rounds: 0,
    },
  })
}

/** Runs a bare implement in a fresh conversation and answers its sessions. */
async function bareImplement(): Promise<CommandSessions> {
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  return api
}

test("auto mode never offers a plan in review, and a bare implement with only it names its request", async () => {
  await repository()
  await reviewRun()
  expect(await autoImplementTargets(root)).toEqual([])
  const api = await bareImplement()
  expect(api.lastNotice()).toBe(
    `No plan can be started now, so nothing was started: ${REVIEW_SLUG} is in review: awaiting the merge of ${URL}.`,
  )
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("auto mode names a plan in review as still unfinished when it ends", async () => {
  await repository()
  await cp(join(root, `docs/plans/${REVIEW_SLUG}`), join(root, `docs/plans/${BROKEN_SLUG}`), {
    recursive: true,
  })
  await writeFile(
    join(root, `docs/plans/${BROKEN_SLUG}/tasks/0101-result.md`),
    "# no frontmatter\n",
  )
  await commitAll(root, `chore: add ${BROKEN_SLUG}`)
  await reviewRun()
  const api = await bareImplement()
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 1 plan attempted; these are still unfinished: ${REVIEW_SLUG}, ${BROKEN_SLUG}.`,
  )
  expect(api.children).toEqual([])
})
