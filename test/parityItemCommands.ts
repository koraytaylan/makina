/** The typed implementation command routes tracker numbers consistently on both hosts. */
import { expect, test } from "bun:test"
import { renameSync } from "node:fs"
import { mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import {
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { withEnv } from "@makina/core/test/env.ts"
import {
  githubLines,
  REPOSITORY,
  TOKEN,
  TOKEN_VARIABLE,
} from "@makina/core/test/factoryDeliveryFixture.ts"
import { withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { withFakeJira } from "@makina/core/test/fakeJira.ts"
import { jiraOptions } from "@makina/core/test/sourceJiraFixture.ts"
import { JQL, jiraTable, writeSettings } from "@makina/core/test/watchToolFixture.ts"
import { toldBy } from "./parityCommandFixture.ts"
import type { Hosted } from "./parityHosts.ts"

/** The numbered plan in the parity fixture collides with a tracker item numbered one. */
function githubRouting(host: () => Promise<Hosted>): void {
  test(
    "a padded GitHub issue number uses the tracker even when a numbered plan exists",
    () =>
      withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
        const checkout = await host()
        const id = github.addIssue({ title: "Outside selection", body: "Do it.", labels: [] })
        await writeSettings(
          checkout.root,
          'base_branch = "main"',
          ...githubLines(github.url),
          "[source]",
          'kind = "github"',
          'approve = "manual"',
        )
        const message = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
          toldBy(checkout, IMPLEMENT_COMMAND_NAME, `000${id}`),
        )
        expect(message).toContain(`${id} is not an open item of GitHub`)
        expect(checkout.calls.creates).toBe(0)
      }),
    PARITY_TEST_TIMEOUT_MS,
  )
}

function jiraRouting(host: () => Promise<Hosted>): void {
  test(
    "Jira refuses a bare number and names the explicit ways to select an issue or a plan",
    () =>
      withFakeJira(jiraOptions("cloud"), async (jira) => {
        const checkout = await host()
        const before = await revParse(checkout.root, "HEAD")
        await writeSettings(
          checkout.root,
          'base_branch = "main"',
          ...jiraTable(jira),
          "[source]",
          'kind = "jira"',
          'approve = "manual"',
          `jql = "${JQL}"`,
        )
        expect(await toldBy(checkout, IMPLEMENT_COMMAND_NAME, "1")).toContain(
          "use a Jira issue key such as ABC-123, or plan:1 for a local plan",
        )
        expect(await toldBy(checkout, IMPLEMENT_COMMAND_NAME, "#0001")).toContain(
          "use a Jira issue key such as ABC-123, or plan:0001 for a local plan",
        )
        // Numeric plan selection cannot be redirected by a checkout-root entry.
        await symlink(join(checkout.root, PLAN_RECORD), join(checkout.root, "335"))
        await mkdir(join(checkout.root, "336"))
        const unknown = await toldBy(checkout, IMPLEMENT_COMMAND_NAME, "plan:335")
        expect(unknown).toContain("plan directory not found: '335'")
        expect(await toldBy(checkout, IMPLEMENT_COMMAND_NAME, "plan:336")).toContain(
          "plan directory not found: '336'",
        )
        expect(jira.calls()).toEqual([])
        expect(checkout.calls.creates).toBe(0)
        expect(await loadCheckpoint(checkout.root, PLAN_SLUG)).toBeUndefined()
        expect(await revParse(checkout.root, "HEAD")).toBe(before)
      }),
    PARITY_TEST_TIMEOUT_MS,
  )
}

function itemCommandScenarios(makeHost: () => Promise<Hosted>): void {
  githubRouting(makeHost)
  jiraRouting(makeHost)
  test(
    "a number whose selected directory changes after precheck admits neither plan",
    async () => {
      const host = await makeHost()
      const before = await revParse(host.root, "HEAD")
      const replacement = "0001-renamed"
      const refused = "the plan target '1' changed since it was checked"
      const message = await toldBy(host, IMPLEMENT_COMMAND_NAME, "1", {
        waitFor: refused,
        beforeAdmission: () =>
          renameSync(join(host.root, PLAN_RECORD), planDirPath(host.root, replacement)),
      })
      expect(message).toContain(refused)
      expect(host.calls.creates).toBe(0)
      expect(await loadCheckpoint(host.root, PLAN_SLUG)).toBeUndefined()
      expect(await loadCheckpoint(host.root, replacement)).toBeUndefined()
      expect(await revParse(host.root, "HEAD")).toBe(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { itemCommandScenarios }
