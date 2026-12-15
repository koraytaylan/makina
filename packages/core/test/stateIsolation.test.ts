import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { errorCode } from "../src/errorMessage.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import {
  hostEnvironment,
  TEST_ISOLATION_KEY,
  TEST_ISOLATION_VALUE,
} from "../src/hostEnvironment.ts"
import { inPathTree } from "../src/planPaths.ts"
import { roleBuildDirectories } from "../src/roleCheckoutOnlyRoots.ts"
import { makinaStateHome } from "../src/stateHome.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

/** An unroutable documentation address (TEST-NET-3): a direct connection would hang, never refuse. */
const OFF_MACHINE_URL = "http://203.0.113.7/v1/messages"
/** What a request through the dead proxy fails with at once; a direct one would wait for a TCP timeout instead. */
const REFUSED_CONNECTION = "ECONNREFUSED"
/** The exit status the refusing stubs end with: the shell's "command not found". */
const REFUSED_EXIT_CODE = 127
/** A variable name that holds a credential. */
const CREDENTIAL_NAME = /(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|_TOKEN|SECRET)$/u

test("the inherited role build directory excludes fixtures and private host state", () => {
  const build = required(roleBuildDirectories(hostEnvironment())[0], "test build directory")
  expect(inPathTree(fixtureScratchRoot(), build)).toBe(false)
  expect(inPathTree(makinaStateHome(), build)).toBe(false)
})

/** The code `fetch` of `url` failed with, or undefined when it was answered. */
function failureCode(url: string, init?: RequestInit): Promise<string | undefined> {
  return within(
    fetch(url, init).then(
      () => undefined,
      (error: unknown) => errorCode(error),
    ),
    `the request to ${url}`,
  )
}

test("a request off this machine is refused at once, while a loopback server stays reachable", async () => {
  expect(await failureCode(OFF_MACHINE_URL, { method: "POST", body: "{}" })).toBe(
    REFUSED_CONNECTION,
  )
  expect(await failureCode("https://api.anthropic.com/v1/messages")).toBe(REFUSED_CONNECTION)
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local") })
  try {
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("local")
  } finally {
    await server.stop(true)
  }
})

test("the real host programs are shadowed by stubs that refuse to run", () => {
  for (const program of ["claude", "opencode", "gh"]) {
    const run = Bun.spawnSync([program, "--version"], { stderr: "pipe" })
    expect(run.exitCode).toBe(REFUSED_EXIT_CODE)
    expect(run.stderr.toString()).toContain(`makina tests refuse to run the real ${program}`)
  }
})

test("Git reaches no remote but a local repository", async () => {
  let connections = 0
  // A loopback listener stands in for a remote: the proxy fence spares loopback, so only Git's own fence keeps it unasked.
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => {
        connections += 1
        socket.end()
      },
      data: () => undefined,
    },
  })
  try {
    const statuses = await Promise.all(
      ["http", "https"].map((scheme) => {
        const git = Bun.spawn(
          ["git", "ls-remote", `${scheme}://127.0.0.1:${listener.port}/repo.git`],
          { stdout: "ignore", stderr: "ignore" },
        )
        return within(git.exited, `git ls-remote over ${scheme}`)
      }),
    )
    expect(statuses.every((status) => status !== 0)).toBe(true)
    expect(connections).toBe(0)
  } finally {
    listener.stop(true)
  }
})

test("no provider or forge credential and none of the developer's host homes reach a test", () => {
  const environment = hostEnvironment()
  const credentials = Object.keys(environment).filter((name) => CREDENTIAL_NAME.test(name))
  expect(credentials).toEqual([])
  expect(environment.ANTHROPIC_BASE_URL).toStartWith("http://127.0.0.1:")
  for (const name of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    expect(environment[name]).not.toStartWith(join(homedir(), ".local"))
    expect(environment[name]).not.toStartWith(join(homedir(), ".config"))
    expect(environment[name]).not.toBe(join(homedir(), ".claude"))
  }
  expect(makinaStateHome()).not.toStartWith(join(homedir(), ".local", "state"))
})

test("a test process the preload did not fence is refused before it reads the environment", () => {
  delete Bun.env[TEST_ISOLATION_KEY]
  try {
    expect(() => makinaStateHome()).toThrow("this test process is not isolated")
  } finally {
    Bun.env[TEST_ISOLATION_KEY] = TEST_ISOLATION_VALUE
  }
  expect(() => makinaStateHome()).not.toThrow()
})
