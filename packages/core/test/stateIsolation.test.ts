import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  hostEnvironment,
  TEST_ISOLATION_KEY,
  TEST_ISOLATION_VALUE,
} from "../src/hostEnvironment.ts"
import { makinaStateHome } from "../src/stateHome.ts"

/** An unroutable documentation address (TEST-NET-3): a direct connection would hang, never refuse. */
const OFF_MACHINE_URL = "http://203.0.113.7/v1/messages"
/** A request through the dead proxy is refused at once; a direct one would wait for a TCP timeout. */
const REFUSED_WITHIN_MS = 2000
/** The exit status the refusing stubs end with: the shell's "command not found". */
const REFUSED_EXIT_CODE = 127
/** A variable name that holds a credential. */
const CREDENTIAL_NAME = /(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|_TOKEN|SECRET)$/u

test("a request off this machine is refused at once, while a loopback server stays reachable", async () => {
  const started = Date.now()
  await expect(fetch(OFF_MACHINE_URL, { method: "POST", body: "{}" })).rejects.toThrow()
  await expect(fetch("https://api.anthropic.com/v1/messages")).rejects.toThrow()
  expect(Date.now() - started).toBeLessThan(REFUSED_WITHIN_MS)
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

test("Git reaches no remote but a local repository", () => {
  const run = Bun.spawnSync(["git", "ls-remote", "https://example.invalid/repo.git"], {
    stderr: "pipe",
  })
  expect(run.exitCode).not.toBe(0)
  expect(run.stderr.toString()).toContain("transport 'https' not allowed")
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
