import { expect, test } from "bun:test"
import { PATH_KEY } from "@makina/core/externalKeys.ts"
import type { KeychainPorts } from "@makina/core/keychainToken.ts"
import type { ProgramOptions, ProgramRun } from "@makina/core/runProgram.ts"
import { rejectionOf } from "@makina/core/test/httpServer.ts"
import { type AuthContext, authCommand } from "../src/authCommand.ts"

const TOKEN = "ghp_exampleTokenValue"
const NOT_FOUND = 44

interface Call {
  readonly args: readonly string[]
  readonly options: ProgramOptions
}

/** A macOS keychain that keeps what `security -i` is told to add, as the account's token. */
function context(secret: string): { auth: AuthContext; calls: Call[]; prompts: string[] } {
  const calls: Call[] = []
  const prompts: string[] = []
  let stored: string | undefined
  const exited = (code: number, stdout = ""): ProgramRun => ({
    ended: "exited",
    code,
    stdout,
    stderr: "",
  })
  const ports: KeychainPorts = {
    platform: () => "macos",
    loginPath: () => Promise.resolve(""),
    run: (_executable, args, options) => {
      calls.push({ args, options })
      if (args[0] === "-i") {
        stored = secret
        return Promise.resolve(exited(0))
      }
      if (args[0] === "delete-generic-password") {
        stored = undefined
        return Promise.resolve(exited(0))
      }
      if (stored === undefined) {
        return Promise.resolve(exited(NOT_FOUND))
      }
      return Promise.resolve(exited(0, stored))
    },
  }
  return {
    calls,
    prompts,
    auth: {
      secret: (prompt) => {
        prompts.push(prompt)
        return Promise.resolve(secret)
      },
      environment: { [PATH_KEY]: "" },
      ports,
    },
  }
}

async function refusalOf(work: Promise<unknown>): Promise<string> {
  return ((await rejectionOf(work, "auth")) as Error).message
}

test("login asks for the token, stores it under the service and host and prints no token", async () => {
  const { auth, calls, prompts } = context(`  ${TOKEN}  `.trim())
  const lines = await authCommand(["login", "github"], auth)
  expect(prompts).toEqual(["GitHub token for github.com: "])
  expect(calls[0]?.options.input).toContain('-a "github:github.com"')
  expect(calls[0]?.options.input).toContain(TOKEN)
  expect(calls.flatMap((call) => call.args).join(" ")).not.toContain(TOKEN)
  expect(lines.join("\n")).toContain('token_source = "keychain" in the [github] table')
  expect(lines.join("\n")).not.toContain(TOKEN)
})

test("login takes the host of another server, and Jira needs one", async () => {
  const { auth, calls } = context(TOKEN)
  await authCommand(["login", "gitlab", "--host", "gitlab.example.com"], auth)
  expect(calls[0]?.options.input).toContain('-a "gitlab:gitlab.example.com"')
  expect(await refusalOf(authCommand(["login", "jira"], auth))).toBe(
    "refused: Jira has no usual host: name the site's, such as --host example.atlassian.net",
  )
  await authCommand(["login", "jira", "--host", "Example.Atlassian.net"], auth)
  expect(calls.at(-2)?.options.input).toContain('-a "jira:example.atlassian.net"')
})

test("logout removes the token, and says so when none was stored", async () => {
  const { auth } = context(TOKEN)
  expect(await authCommand(["logout", "github"], auth)).toEqual([
    "No GitHub token for github.com was stored.",
  ])
  await authCommand(["login", "github"], auth)
  expect(await authCommand(["logout", "github"], auth)).toEqual([
    "Removed the GitHub token for github.com from the keychain.",
  ])
})

test("an unknown action, service, flag or host is refused before the secret is asked", async () => {
  const { auth, prompts, calls } = context(TOKEN)
  expect(await refusalOf(authCommand([], auth))).toContain("say login or logout")
  expect(await refusalOf(authCommand(["login", "svn"], auth))).toContain("name a service")
  expect(await refusalOf(authCommand(["login", "github", "--site", "x"], auth))).toContain(
    "unexpected words after the service",
  )
  expect(await refusalOf(authCommand(["login", "github", "--host"], auth))).toContain(
    "unexpected words after the service",
  )
  expect(
    await refusalOf(
      authCommand(["login", "github", "--host", "https://ghe.example.com/api"], auth),
    ),
  ).toBe("refused: --host takes a host such as github.com, not an address with a scheme or a path")
  expect(prompts).toEqual([])
  expect(calls).toEqual([])
})

test("a token that is empty after trimming is refused and nothing is stored", async () => {
  const { auth, calls } = context("   ")
  expect(await refusalOf(authCommand(["login", "github"], auth))).toBe(
    "refused: the token is empty or holds a line break or another control character",
  )
  expect(calls).toEqual([])
})
