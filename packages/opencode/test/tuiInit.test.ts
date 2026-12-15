import { beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { withEnv } from "../../core/test/env.ts"
import { initTestRepository, scratchDirectories } from "../../core/test/execution.ts"
import { withFakeJira } from "../../core/test/fakeJira.ts"
import { TOKEN } from "../../core/test/sourceJiraFixture.ts"
import { runInit } from "../src/tuiInit.ts"

const fixture = scratchDirectories("makina-tui-init-")

/** A folder that is no repository, which a TUI is invoked from unless a test says otherwise. */
let plainFolder = ""

beforeEach(async () => {
  plainFolder = await fixture()
})

/** The dialogs a person answers: each select takes the option whose title starts the line, in order. */
interface Person {
  /** Titles to pick, by the start of the dialog's title. */
  picks: Record<string, string>
  /** Texts typed into prompts, in order. */
  typed: string[]
}

/** A TUI context over scripted dialogs that records what it was sent and told. */
function tui(
  person: Person,
  route: unknown = { type: "session", [SESSION_ID_FIELD]: "s1" },
  directory = plainFolder,
) {
  const sent: unknown[] = []
  const toasts: unknown[] = []
  const titles: string[] = []
  const context = {
    location: { directory },
    client: {
      session: {
        command: (input: unknown) => {
          sent.push(input)
          return Promise.resolve()
        },
      },
    },
    ui: {
      router: { current: () => route },
      toast: {
        show: (input: unknown) => {
          toasts.push(input)
        },
      },
      dialog: {
        select: (input: { title: string; options: { title: string; value: unknown }[] }) => {
          titles.push(input.title)
          const key = Object.keys(person.picks).find((start) => input.title.startsWith(start))
          if (key === undefined) {
            return Promise.resolve(undefined)
          }
          const option = input.options.find((candidate) => candidate.title === person.picks[key])
          return Promise.resolve(option?.value)
        },
        prompt: () => Promise.resolve(person.typed.shift()),
      },
    },
  } as unknown as TuiContext
  return { context, sent, toasts, titles }
}

const PLANS_PICKS = {
  "Source:": "Plans written in this repository",
  "Delivery:": "Land it on the base branch here",
  "Landing:": "As one squashed commit",
  "Concurrency:": "1",
  "Guide:": "No, commit nothing",
  "Confirm:": "Write them",
}

test("a bare init asks the wizard's questions as dialogs and sends the answers as the server command's flags, marked as a whole setup", async () => {
  const { context, sent, titles } = tui({ picks: PLANS_PICKS, typed: [] })
  await runInit(context, "")
  expect(titles[0]).toStartWith("Source:")
  expect(sent).toEqual([
    {
      [SESSION_ID_FIELD]: "s1",
      name: INIT_COMMAND_TEXT.name,
      text: '--source "plans" --delivery "local" --land-strategy "squash" --concurrency "1" --guide "no" --setup',
      delivery: "steer",
    },
  ])
})

test("a folder typed with the command is kept in front of the flags", async () => {
  const { context, sent } = tui({ picks: PLANS_PICKS, typed: [] })
  await runInit(context, "new project")
  expect((sent[0] as { text: string }).text).toStartWith('new project --source "plans"')
})

test("a typed answer comes from the prompt that Type another answer opens", async () => {
  const { context, sent } = tui({
    picks: { ...PLANS_PICKS, "Concurrency:": "Type another answer…" },
    typed: ["6"],
  })
  await runInit(context, "")
  expect((sent[0] as { text: string }).text).toContain('--concurrency "6"')
})

test("flags typed with the command skip the wizard and go to the server as they are", async () => {
  const { context, sent, titles } = tui({ picks: {}, typed: [] })
  await runInit(context, "--source plans --guide no")
  expect(titles).toEqual([])
  expect((sent[0] as { text: string }).text).toBe("--source plans --guide no")
})

test("a dismissed dialog sends nothing, and no open session is refused", async () => {
  const dismissed = tui({ picks: { "Source:": "Plans written in this repository" }, typed: [] })
  await runInit(dismissed.context, "")
  expect(dismissed.sent).toEqual([])
  expect(dismissed.toasts[0]).toMatchObject({ message: "Cancelled — nothing written" })
  const noSession = tui({ picks: PLANS_PICKS, typed: [] }, { type: "home" })
  await runInit(noSession.context, "")
  expect(noSession.sent).toEqual([])
  expect(noSession.toasts[0]).toMatchObject({ title: "Makina init refused", variant: "error" })
})

test("a repository that is already set up is asked what to change, and answers kept after a failed check go with --skip-check", async () => {
  const root = await fixture()
  await initTestRepository(root)
  const settings = [
    "[jira]",
    'site = "https://example.atlassian.net"',
    'email_env = "MAKINA_TUI_INIT_UNSET_EMAIL"',
    'token_env = "MAKINA_TUI_INIT_UNSET_TOKEN"',
    "",
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC"',
    "",
  ].join("\n")
  await Bun.write(join(root, ".makina/factory.toml"), settings)
  const { context, sent, titles } = tui(
    {
      picks: {
        "Setup:": "Nothing, just check them",
        "Check:": "Save them anyway, I will fix it",
      },
      typed: [],
    },
    undefined,
    root,
  )
  await runInit(context, "")
  expect(titles[0]).toStartWith("Setup: The settings now: work from Jira")
  expect(titles[1]).toStartWith("Check: The check did not pass")
  const { text } = sent[0] as { text: string }
  expect(text).toContain('--source "jira"')
  expect(text).toContain('--jql "project = ABC"')
  expect(text).toEndWith("--setup --skip-check")
})

test("malformed flags show an error toast without throwing, and --skip-check or --setup bypasses the wizard", async () => {
  const invalid = tui({ picks: {}, typed: [] })
  await runInit(invalid.context, "--bogus-flag value")
  expect(invalid.sent).toEqual([])
  expect(invalid.toasts[0]).toMatchObject({ title: "Makina init failed", variant: "error" })

  const skipped = tui({ picks: {}, typed: [] })
  await runInit(skipped.context, "--skip-check")
  expect(skipped.titles).toEqual([])
  expect((skipped.sent[0] as { text: string }).text).toBe("--skip-check")
})

test("Nothing, just check them shows a toast and skips sending a redundant command when the check passes", async () => {
  const jiraTokenEnv = "MAKINA_TUI_INIT_JIRA_TOKEN"
  await withFakeJira({ deployment: "datacenter", token: TOKEN }, async (jira) => {
    const root = await fixture()
    await initTestRepository(root)
    const settings = [
      "[jira]",
      `site = "${jira.connection.site}"`,
      'deployment = "datacenter"',
      `token_env = "${jiraTokenEnv}"`,
      "",
      "[source]",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC"',
      "",
    ].join("\n")
    await Bun.write(join(root, ".makina/factory.toml"), settings)
    const { context, sent, toasts } = tui(
      {
        picks: { "Setup:": "Nothing, just check them" },
        typed: [],
      },
      undefined,
      root,
    )
    await withEnv({ [jiraTokenEnv]: TOKEN }, () => runInit(context, ""))
    expect(sent).toEqual([])
    expect(toasts[0]).toMatchObject({ title: "Makina settings checked", variant: "success" })
  })
})

test("an explicit existing repository folder loads its configured defaults in the wizard", async () => {
  const target = await fixture()
  await initTestRepository(target)
  const settings = [
    "[jira]",
    'site = "https://example.atlassian.net"',
    'email_env = "MAKINA_TUI_INIT_UNSET_EMAIL"',
    'token_env = "MAKINA_TUI_INIT_UNSET_TOKEN"',
    "",
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC"',
    "",
  ].join("\n")
  await Bun.write(join(target, ".makina/factory.toml"), settings)
  const { context, sent, titles } = tui({
    picks: {
      "Setup:": "Nothing, just check them",
      "Check:": "Save them anyway, I will fix it",
    },
    typed: [],
  })
  await runInit(context, target)
  expect(titles[0]).toStartWith("Setup:")
  expect((sent[0] as { text: string }).text).toStartWith(`${target} `)
})
