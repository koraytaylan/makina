import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import { readAutoResumeMarker, writeAutoResumeMarker } from "@makina/core/backgroundRun.ts"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import {
  deliverySettingsLines,
  REPOSITORY,
  saveReviewRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "@makina/core/test/deliverySettleFixtures.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { type FakeGithub, withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A remote the open look never fetches from; delivery reads only its name and URL. */
const UNFETCHED_REMOTE = "/nonexistent/acme/widgets.git"

/** The fixture plan's run saved in review on `github`, with settings that reach it; the request's URL. */
async function reviewRun(github: FakeGithub): Promise<string> {
  await repository(`${deliverySettingsLines(github).join("\n")}\n`)
  await gitOk(root, ["remote", "add", "origin", UNFETCHED_REMOTE])
  const base = await revParse(root, "HEAD")
  const checkpoint = await saveReviewRun(github, {
    root,
    slug: RESULT_SLUG,
    planDir: `docs/plans/${RESULT_SLUG}`,
    base,
    head: base,
    worktree: integrationWorktreePath(root, RESULT_SLUG),
  })
  return checkpoint.delivery.url
}

test("the implement tool on a plan in review looks at its request and starts no role and no proof", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const url = await reviewRun(github)
    const api = new CommandSessions(() => root)
    const { tool } = await command(api)
    const report = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () => executeFactory(tool))
    expect(report).toContain(
      `nothing to run: plan ${RESULT_SLUG} is in review; pull request ${url} is open`,
    )
    expect(api.children).toEqual([])
    expect(existsSync(attemptRecordDirectory(root, RESULT_SLUG, "admissions"))).toBe(false)
    expect((await loadCheckpoint(root, RESULT_SLUG))?.phase).toBe("review")
    expect(report).not.toContain(TOKEN)
  })
})

test("a plan in review is never resumed by the startup pass, even with a resume marker", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    await reviewRun(github)
    writeAutoResumeMarker(root, RESULT_SLUG, {
      at: Date.now(),
      attempts: 1,
      reason: "plugin unloaded",
    })
    const asked = github.requests.length
    const api = new CommandSessions(() => root)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () => command(api))
    expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
    expect(api.children).toEqual([])
    expect(github.requests.length).toBe(asked)
    expect(existsSync(attemptRecordDirectory(root, RESULT_SLUG, "admissions"))).toBe(false)
    expect((await loadCheckpoint(root, RESULT_SLUG))?.phase).toBe("review")
  })
})
