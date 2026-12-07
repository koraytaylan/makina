/**
 * The setup's own prompt for a keychain token: a check that finds the token missing asks for it in
 * the system's hidden-input prompt, stores it, and goes on; where no prompt can be shown, or the person
 * declines, the token stays missing and the check says how to store it.
 */
import { beforeEach, expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { keychainSetup } from "../src/initCredentials.ts"
import { checkInitSettings } from "../src/initVerify.ts"
import type { KeychainPorts } from "../src/keychainToken.ts"
import type { ProgramRun } from "../src/runProgram.ts"
import type { SecretPromptPorts } from "../src/securePrompt.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jiraOptions, TOKEN } from "./sourceJiraFixture.ts"

const scratch = scratchDirectories("makina-init-credentials-")
const NOT_FOUND = 44
const FAILED = 1
const NO_ENVIRONMENT = {}
const ADDED_ITEM = /-a "(?<account>[^"]*)" -w "(?<token>[^"]*)"/u

let root = ""

beforeEach(async () => {
  root = await scratch()
  await initTestRepository(root)
})

function exited(code: number, stdout = "", stderr = ""): ProgramRun {
  return { ended: "exited", code, stdout, stderr }
}

/** A macOS keychain that keeps what `security -i` is told to add, by account. */
function memoryKeychain(): { ports: KeychainPorts; items: Map<string, string> } {
  const items = new Map<string, string>()
  const ports: KeychainPorts = {
    platform: () => "macos",
    loginPath: () => Promise.resolve(""),
    run: (_executable, args, options) => {
      if (args[0] === "-i") {
        const added = ADDED_ITEM.exec(options.input ?? "")
        items.set(added?.groups?.account ?? "", added?.groups?.token ?? "")
        return Promise.resolve(exited(0))
      }
      const stored = items.get(args.at(args.indexOf("-a") + 1) ?? "")
      if (stored === undefined) {
        return Promise.resolve(exited(NOT_FOUND))
      }
      return Promise.resolve(exited(0, stored))
    },
  }
  return { ports, items }
}

/** A prompt that answers with `run`, recording the script it was shown. */
function prompt(run: () => ProgramRun): { ports: SecretPromptPorts; shown: string[] } {
  const shown: string[] = []
  return {
    shown,
    ports: {
      platform: () => "macos",
      loginPath: () => Promise.resolve(""),
      run: (_executable, args) => {
        shown.push(args.join(" "))
        return Promise.resolve(run())
      },
    },
  }
}

function jiraConfig(url: string) {
  return parseFactoryConfig(
    [
      "[jira]",
      `site = "${url}"`,
      'deployment = "datacenter"',
      'token_source = "keychain"',
      "",
      "[source]",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC"',
      "",
    ].join("\n"),
  )
}

test("a missing keychain token is asked for in the secure prompt, stored, and the check goes on", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "First" })
    const keychain = memoryKeychain()
    const asked = prompt(() => exited(0, `${TOKEN}\n`))
    const check = await checkInitSettings(
      { root, config: jiraConfig(jira.url), ports: keychain.ports, environment: NO_ENVIRONMENT },
      undefined,
      keychainSetup(NO_ENVIRONMENT, { keychain: keychain.ports, prompt: asked.ports }),
    )
    expect(check.ok).toBe(true)
    expect(check.lines[0]).toBe(
      `Stored the Jira token for ${new URL(jira.url).host} in the system keychain.`,
    )
    expect(check.lines[1]).toContain("selects 1 item now: ABC-1")
    expect([...keychain.items.values()]).toEqual([TOKEN])
    expect(asked.shown).toHaveLength(1)
    expect(asked.shown[0]).toContain("with hidden answer")
    expect(check.lines.join("\n")).not.toContain(TOKEN)
  })
})

test("a token already in the keychain is never asked for", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const keychain = memoryKeychain()
    keychain.items.set(`jira:${new URL(jira.url).host}`, TOKEN)
    const asked = prompt(() => exited(0, "unused\n"))
    const check = await checkInitSettings(
      { root, config: jiraConfig(jira.url), ports: keychain.ports, environment: NO_ENVIRONMENT },
      undefined,
      keychainSetup(NO_ENVIRONMENT, { keychain: keychain.ports, prompt: asked.ports }),
    )
    expect(check.ok).toBe(true)
    expect(asked.shown).toEqual([])
  })
})

/** The check of a Jira source whose keychain is empty, shown a prompt that answers with `run`. */
async function checkedWithPrompt(
  url: string,
  run: () => ProgramRun,
): Promise<{ check: Awaited<ReturnType<typeof checkInitSettings>>; stored: number }> {
  const keychain = memoryKeychain()
  const check = await checkInitSettings(
    { root, config: jiraConfig(url), ports: keychain.ports, environment: NO_ENVIRONMENT },
    undefined,
    keychainSetup(NO_ENVIRONMENT, { keychain: keychain.ports, prompt: prompt(run).ports }),
  )
  return { check, stored: keychain.items.size }
}

test("a prompt the person cancels, or that cannot be shown, leaves the token missing and says how to store it", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const advice = `run makina auth login jira --host ${new URL(jira.url).host} in a terminal`
    const cancelled = await checkedWithPrompt(jira.url, () =>
      exited(FAILED, "", "execution error: User canceled. (-128)"),
    )
    const unavailable = await checkedWithPrompt(
      jira.url,
      () => ({ ended: "failed", reason: "no window server" }) as const,
    )
    for (const { check, stored } of [cancelled, unavailable]) {
      expect(check.ok).toBe(false)
      expect(check.lines[0]).toContain(advice)
      expect(stored).toBe(0)
    }
  })
})

test("without a credential setup the check never prompts, as a script's flags never do", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const keychain = memoryKeychain()
    const check = await checkInitSettings({
      root,
      config: jiraConfig(jira.url),
      ports: keychain.ports,
      environment: NO_ENVIRONMENT,
    })
    expect(check.ok).toBe(false)
    expect(check.lines[0]).toContain("holds no token")
  })
})
