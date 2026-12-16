/** The typed implementation command routes tracker numbers consistently on both hosts. */
import { expect, test } from "bun:test"
import { PARITY_TEST_TIMEOUT_MS } from "@makina/claude/test/parityFixtures.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { revParse } from "@makina/core/gitRepository.ts"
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
import type { Hosted } from "./parityHosts.ts"

/** The numbered plan in the parity fixture collides with a tracker item numbered one. */
function itemCommandScenarios(
  host: () => Promise<Hosted>,
  toldBy: (host: Hosted, name: string, argument: string) => Promise<string>,
): void {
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
        const unknown = await toldBy(checkout, IMPLEMENT_COMMAND_NAME, "plan:335")
        expect(unknown).toContain("plan directory not found: '335'")
        expect(jira.calls()).toEqual([])
        expect(checkout.calls.creates).toBe(0)
        expect(await revParse(checkout.root, "HEAD")).toBe(before)
      }),
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { itemCommandScenarios }
