/** `/makina-implement <number>` on OpenCode when the settings name a tracker: the number is a tracker item, never a plan. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { withFakeGithub } from "@makina/core/test/fakeGithub.ts"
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

/** The variable the settings name for the tracker token, and the value the fake service takes. */
const TOKEN_VARIABLE = "ITEM_COMMAND_TOKEN"
const TOKEN_VALUE = "item-command-value"
const LABEL = "spec:specified"

test("a number is refused as a tracker item that the settings do not select, with no model turn and no plan lookup", () =>
  withFakeGithub({ repository: "acme/widgets", token: TOKEN_VALUE }, async (github) => {
    await repository()
    const unlabelled = github.addIssue({ title: "Epic", body: "Do it.", labels: [] })
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(
      join(root, ".makina/factory.toml"),
      [
        "[github]",
        `token_env = "${TOKEN_VARIABLE}"`,
        `api_url = "${github.url}"`,
        'repository = "acme/widgets"',
        "[source]",
        'kind = "github"',
        'approve = "automatic"',
        `labels = ["${LABEL}"]`,
        "",
      ].join("\n"),
    )
    const api = new CommandSessions(() => root)
    const { command: implement } = await command(api)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN_VALUE }, () =>
      implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME} ${unlabelled}` },
        delivery: "steer",
      } as never),
    )
    expect(api.parentPrompts).toEqual([])
    expect(api.children).toEqual([])
    expect(api.lastNotice()).toContain(`${unlabelled} is not an open item of GitHub`)
    expect(api.lastNotice()).toContain(LABEL)
    expect(api.lastNotice()).not.toContain("plan")
  }))
