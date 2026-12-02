import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { link, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { HOME_KEY } from "@makina/core/externalKeys.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { SEATBELT } from "@makina/core/test/sandboxMechanism.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { LOOPBACK_HOST } from "../src/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { createRoleSupervisor } from "../src/roleProcesses.ts"
import { MCP_CONFIG_FILE, RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { requireRoleSandbox, SANDBOX_REQUIRED_MESSAGE } from "../src/roleSandboxStart.ts"
import { roleFlags } from "../src/roleSettings.ts"
import { bindClaudeRoleRuntime } from "../src/sessionRuntime.ts"
import type { ClaudeRoleRuntime } from "../src/sessionState.ts"
import {
  fixture,
  removeRoleHookFixtures,
  roleSpec,
  withoutBubblewrap,
} from "./claudeRoleHarness.ts"
import {
  checkout,
  engine,
  environmentedRole,
  failureTextOf,
  MAIN_SESSION,
} from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-role-sandbox-start-")

afterEach(removeRoleHookFixtures)

let unbind: (() => void) | undefined
afterEach(() => {
  unbind?.()
  unbind = undefined
})

/** The engine's role runtime over the real supervisor and process factory, with `stateRoot` as its protected state. */
function bindRealRuntime(stateRoot: string): void {
  const runtime: ClaudeRoleRuntime = {
    roles: createRoleSupervisor({
      executable: ROLE_EXECUTABLE,
      graceMs: 0,
      createProcess: createRoleProcessFactory(roleFlags),
    }),
    bridge: {
      url: `http://${LOOPBACK_HOST}:1/mcp`,
      register: () => ({ token: "sandbox-start-token" }),
      unregister: () => undefined,
      close: () => Promise.resolve(),
    },
    stateRoot,
    protectedPaths: [stateRoot],
    invokeTool: () => Promise.reject(new Error("no tool is invoked in this test")),
    mainFacts: () => undefined,
    publish: () => undefined,
  }
  unbind = bindClaudeRoleRuntime(runtime)
}

/** The state a role start writes, which a refused start must leave absent. */
const STARTED_STATE = [RULES_FILE, MCP_CONFIG_FILE, ROLE_RECORD_FILE]

/** The mode of the fake program below. */
const EXECUTABLE_MODE = 0o755
/** A bubblewrap too old to clear an environment: it rejects `--clearenv` and accepts every other view. */
const BUBBLEWRAP_WITHOUT_CLEARENV = `#!/bin/sh
case " $* " in
  *" --clearenv "*) exit 1 ;;
esac
exit 0
`

// These three remove bubblewrap from the PATH, which names no host without Seatbelt: macOS runs Seatbelt by its
// absolute path, and claudeRoleSeatbeltStart.test.ts proves the same refusals there, inside a real outer sandbox.
describe.skipIf(SEATBELT)("a bubblewrap too old to clear an environment", () => {
  test("a bubblewrap that cannot clear an environment refuses the start, plain and checkout-only alike", async () => {
    const f = await fixture(implementingArchitectRules())
    const plain = roleSpec(f, implementingArchitectRules())
    const checkoutOnly = roleSpec(f, readOnlyArchitectRules())
    await withoutBubblewrap(
      async () => {
        await expect(requireRoleSandbox(plain)).rejects.toThrow(SANDBOX_REQUIRED_MESSAGE)
        await expect(requireRoleSandbox(checkoutOnly)).rejects.toThrow(SANDBOX_REQUIRED_MESSAGE)
      },
      (bare) =>
        writeFile(join(bare, "bwrap"), BUBBLEWRAP_WITHOUT_CLEARENV, { mode: EXECUTABLE_MODE }),
    )
  })
})

describe.skipIf(SEATBELT)("a role started without bubblewrap", () => {
  test("without bubblewrap a role does not start: the refusal is plain, and it writes no role state", async () => {
    const directory = await checkout(scratch)
    const stateRoot = join(await realpath(await scratch()), "state")
    bindRealRuntime(stateRoot)
    const api = engine(directory, MAIN_SESSION)
    const sessionId = await environmentedRole(api, directory)
    const failure = await withoutBubblewrap(() =>
      failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
    )
    expect(failure).toBe(`refused: ${SANDBOX_REQUIRED_MESSAGE}`)
    for (const name of STARTED_STATE) {
      expect(existsSync(join(stateRoot, sessionId, name))).toBe(false)
    }
  })
})

describe.skipIf(SEATBELT)("the start gate without bubblewrap", () => {
  test("without bubblewrap the start gate refuses a plain role and a checkout-only role alike", async () => {
    const f = await fixture(implementingArchitectRules())
    const checkoutOnly = await fixture(readOnlyArchitectRules())
    const specs = [
      roleSpec(f, implementingArchitectRules()),
      roleSpec(checkoutOnly, readOnlyArchitectRules()),
    ]
    const refusals = await withoutBubblewrap(() =>
      Promise.all(
        specs.map((spec) =>
          requireRoleSandbox(spec).then(
            () => "",
            (error: Error) => error.message,
          ),
        ),
      ),
    )
    expect(refusals).toEqual([
      `refused: ${SANDBOX_REQUIRED_MESSAGE}`,
      `refused: ${SANDBOX_REQUIRED_MESSAGE}`,
    ])
  })
})

describe.skipIf(!(await sandboxAvailable(process.cwd())))("under bubblewrap", () => {
  test("the start gate passes for a plain role and for a checkout-only role when bubblewrap creates their sandboxes", async () => {
    const f = await fixture(implementingArchitectRules())
    await expect(
      requireRoleSandbox(roleSpec(f, implementingArchitectRules())),
    ).resolves.toBeUndefined()
    const checkoutOnly = await fixture(readOnlyArchitectRules())
    await expect(
      requireRoleSandbox(roleSpec(checkoutOnly, readOnlyArchitectRules())),
    ).resolves.toBeUndefined()
  })

  test("a checkout name linked to protected state refuses the role's start, and no role state is written", async () => {
    const directory = await checkout(scratch)
    const stateRoot = await realpath(await scratch())
    bindRealRuntime(stateRoot)
    const secret = join(stateRoot, "bridge-token")
    await writeFile(secret, "secret\n")
    await link(secret, join(directory, "leak"))
    const api = engine(directory, MAIN_SESSION)
    // The role's build directory and home are its own fixtures, so the writable trees the start walks are the checkout,
    // that build directory and the toolchain homes under that empty home, not this host's caches. The home lies outside
    // the build directory: a writable tree that held it would be refused before the hard-link check.
    const build = await realpath(await scratch())
    const home = join(await realpath(await scratch()), "home")
    const sessionId = await environmentedRole(api, directory, join(build, "scratch"), {
      [HOME_KEY]: home,
    })
    const failure = await failureTextOf(
      api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
    )
    expect(failure).toContain("is a second name for a protected file")
    expect(failure).toContain(join(directory, "leak"))
    for (const name of STARTED_STATE) {
      expect(existsSync(join(stateRoot, sessionId, name))).toBe(false)
    }
  })
})
