/** Auto mode and the one plan in flight with request delivery; local delivery keeps its old answers. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { type FakeGithub, fakeGithub } from "@makina/core/test/fakeGithub.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  PASSING_PROOF_SETTINGS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const FIRST_SLUG = "0001-result"
const SECOND_SLUG = "0002-second"
const REPOSITORY = "acme/widgets"
const TOKEN_VARIABLE = "MAKINA_AUTO_FORGE_TOKEN"
const TOKEN = "test-token"
const remoteDirectories = scratchDirectories("makina-auto-delivery-remote-")

/** The fixture's settings with request delivery to `github`. */
function deliverySettings(github: FakeGithub): string {
  return `${PASSING_PROOF_SETTINGS}[github]\ntoken_env = "${TOKEN_VARIABLE}"\napi_url = "${github.url}"\nrepository = "${REPOSITORY}"\n[delivery]\nkind = "pull_request"\nforge = "github"\n`
}

/** The fixture repository with a second plan, its `main` pushed to a fresh bare `origin`. */
async function deliveringRepository(): Promise<FakeGithub> {
  const remote = join(await remoteDirectories(), "remote.git")
  const github = await fakeGithub({ repository: REPOSITORY, token: TOKEN, bareRepository: remote })
  await repository(deliverySettings(github))
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
  await gitOk(root, ["init", "-q", "--bare", remote])
  await gitOk(root, ["remote", "add", "origin", remote])
  await gitOk(root, ["push", "-q", "origin", "main"])
  return github
}

/** Runs a bare `/makina-implement` in the fixture's conversation. */
async function implement(api: CommandSessions): Promise<void> {
  const { command: selected } = await command(api)
  await selected.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
}

test("auto mode ends after a delivery with one notice, and the next plan is refused while the request is open", async () => {
  const github = await deliveringRepository()
  try {
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const api = new CommandSessions(() => root)
      await implement(api)
      const ended = await api.waitForNoticeContaining("Makina auto mode ended")
      const url = `${github.url}/${REPOSITORY}/pull/1`
      expect(String(ended.description)).toBe(
        `Makina auto mode ended: ${FIRST_SLUG} is in review at ${url} after 1 plan attempted. With request delivery one plan is in flight at a time, so auto mode starts nothing more while that request is open; once it is merged, /${IMPLEMENT_COMMAND_NAME} ${FIRST_SLUG} looks at the request and lands the plan.`,
      )
      expect((await loadCheckpoint(root, FIRST_SLUG))?.phase).toBe("review")
      expect(await loadCheckpoint(root, SECOND_SLUG)).toBeUndefined()
      expect(api.reports.some((text) => text.includes(`delivered: plan ${FIRST_SLUG}`))).toBe(true)
      const { tool } = await command(new CommandSessions(() => root))
      expect(await executeFactory(tool, { input: { plan: SECOND_SLUG } })).toBe(
        `Makina factory refused to start: ${FIRST_SLUG} is in review at ${url}; with request delivery one plan is in flight at a time, so ${SECOND_SLUG} starts after that request is merged`,
      )
      expect(await loadCheckpoint(root, SECOND_SLUG)).toBeUndefined()
    })
  } finally {
    await github.stop()
  }
})

test("with local delivery auto mode lands each plan and carries on, and no plan is refused as in flight", async () => {
  await repository()
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
  const api = new CommandSessions(() => root)
  await implement(api)
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toStartWith("Makina auto mode finished: 2 plans ")
  expect((await loadCheckpoint(root, FIRST_SLUG))?.phase).toBe("landed")
  const said = [...api.reports, ...api.notices.map((notice) => String(notice.description))]
  expect(said.join("\n")).not.toContain("in flight")
})
