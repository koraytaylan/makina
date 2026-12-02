import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { link, mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { CARGO_HOME_KEY, HOME_KEY, MAKINA_ROLE_TOOLCHAINS_KEY } from "@makina/core/externalKeys.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import { TMP_VARIABLE, withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { LOOPBACK_HOST } from "../src/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import type { LinkCheck } from "../src/roleHardLinks.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { createRoleSupervisor } from "../src/roleProcesses.ts"
import { MCP_CONFIG_FILE, RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { requireSafeWritableTrees, writableTreeRefusal } from "../src/roleProcessWritable.ts"
import { roleFlags } from "../src/roleSettings.ts"
import { bindClaudeRoleRuntime } from "../src/sessionRuntime.ts"
import type { ClaudeRoleRuntime } from "../src/sessionState.ts"
import { DEVELOPER_RULES, fixture, removeRoleHookFixtures, roleSpec } from "./claudeRoleHarness.ts"
import {
  checkout,
  engine,
  environmentedRole,
  failureTextOf,
  MAIN_SESSION,
} from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-writable-trees-")

afterEach(removeRoleHookFixtures)

/** A check whose protected state and plugin code are the given paths, and whose writable trees are `writableTrees`. */
function checkWith(writableTrees: string[]): LinkCheck {
  return {
    protectedPaths: ["/state/role", "/code/plugin"],
    stateTrees: ["/state/role"],
    roleTrees: ["/work/checkout"],
    writableTrees,
    unwritableTrees: [],
  }
}

describe("a writable tree that is the filesystem root, holds the home or holds protected state", () => {
  test("the filesystem root is refused plainly, naming the root", () => {
    const refusal = writableTreeRefusal(checkWith(["/"]), "/home/u")
    expect(refusal).toBe(
      "refused: / is the filesystem root, which a role may not write, so the role does not start",
    )
  })

  test("a writable tree that contains the home directory is refused, naming the home", () => {
    expect(writableTreeRefusal(checkWith(["/home"]), "/home/u")).toContain(
      "writable tree /home holds the home directory /home/u",
    )
    expect(writableTreeRefusal(checkWith(["/home/u"]), "/home/u")).toContain(
      "writable tree /home/u holds the home directory /home/u",
    )
  })

  test("a writable tree that contains protected state or the plugin's code is refused, naming the protected path", () => {
    expect(writableTreeRefusal(checkWith(["/state"]), "/home/u")).toContain(
      "writable tree /state holds protected path /state/role",
    )
    expect(writableTreeRefusal(checkWith(["/code"]), "/home/u")).toContain(
      "writable tree /code holds protected path /code/plugin",
    )
  })

  test("writable trees that hold neither, or only share a name prefix with protected state, are not refused", () => {
    expect(
      writableTreeRefusal(checkWith(["/work/checkout", "/cache/bun"]), "/home/u"),
    ).toBeUndefined()
    expect(writableTreeRefusal(checkWith(["/state/role-notes"]), "/home/u")).toBeUndefined()
  })
})

/**
 * The start checks of a role with `rules` whose build directory holds a second name for a planning checkout's file,
 * which its state home protects. Its home is an empty fixture, so the only trees its shell writes are its checkout
 * and that build directory.
 */
function startWithLinkedBuildName(rules: PermissionRule[]): Promise<void> {
  return withStateHome("claude-writable-trees-", async () => {
    const made = await fixture(rules)
    const planning = join(makinaStateHome(), "planning", "repo", "batch")
    await mkdir(join(planning, ".git"), { recursive: true })
    await writeFile(join(planning, "PLAN.md"), "plan\n")
    const state = await realpath(makinaStateHome())
    const build = await realpath(await scratch())
    await link(join(planning, "PLAN.md"), join(build, "plan-copy.md"))
    await requireSafeWritableTrees(
      {
        ...roleSpec(made, rules),
        stateDir: join(state, "role"),
        maskPaths: [state],
        env: {
          [TMP_VARIABLE]: join(build, "scratch"),
          [HOME_KEY]: join(await realpath(await scratch()), "home"),
        },
      },
      new AbortController().signal,
    )
  })
}

describe("a name for protected state in a tree only a role's shell writes", () => {
  test("refuses the start of a role whose rules allow it a shell", async () => {
    await expect(startWithLinkedBuildName(implementingArchitectRules())).rejects.toThrow(
      "plan-copy.md is a second name for a protected file",
    )
  })

  test("does not refuse a role whose rules allow it no shell, which writes only its checkout", async () => {
    await expect(startWithLinkedBuildName(DEVELOPER_RULES)).resolves.toBeUndefined()
  })
})

/** The engine's role runtime over the real supervisor and process factory, with `stateRoot` as its protected state. */
function bindRealRuntime(stateRoot: string): () => void {
  const runtime: ClaudeRoleRuntime = {
    roles: createRoleSupervisor({
      executable: ROLE_EXECUTABLE,
      graceMs: 0,
      createProcess: createRoleProcessFactory(roleFlags),
    }),
    bridge: {
      url: `http://${LOOPBACK_HOST}:1/mcp`,
      register: () => ({ token: "writable-trees-token" }),
      unregister: () => undefined,
      close: () => Promise.resolve(),
    },
    stateRoot,
    protectedPaths: [stateRoot],
    invokeTool: () => Promise.reject(new Error("no tool is invoked in this test")),
    mainFacts: () => undefined,
    publish: () => undefined,
  }
  return bindClaudeRoleRuntime(runtime)
}

/** The state a role start writes, which a refused start must leave absent. */
const STARTED_STATE = [RULES_FILE, MCP_CONFIG_FILE, ROLE_RECORD_FILE]

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "under bubblewrap, a role whose writable tree is unsafe",
  () => {
    test("a build directory that is the filesystem root refuses the start plainly, and writes no role state", async () => {
      const directory = await checkout(scratch)
      const stateRoot = join(await realpath(await scratch()), "state")
      const unbind = bindRealRuntime(stateRoot)
      try {
        const api = engine(directory, MAIN_SESSION)
        const sessionId = await environmentedRole(api, directory, "/makina-writable-probe")
        const failure = await failureTextOf(
          api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
        )
        expect(failure).toContain("/ is the filesystem root, which a role may not write")
        for (const name of STARTED_STATE) {
          expect(existsSync(join(stateRoot, sessionId, name))).toBe(false)
        }
      } finally {
        unbind()
      }
    })

    test("a toolchain home that is the role's home directory refuses the start, and writes no role state", async () => {
      const directory = await checkout(scratch)
      const stateRoot = join(await realpath(await scratch()), "state")
      const unbind = bindRealRuntime(stateRoot)
      try {
        const build = await realpath(await scratch())
        const home = join(build, "home")
        const api = engine(directory, MAIN_SESSION)
        const sessionId = await environmentedRole(api, directory, join(build, "scratch"), {
          [HOME_KEY]: home,
          [CARGO_HOME_KEY]: home,
          [MAKINA_ROLE_TOOLCHAINS_KEY]: "cargo",
        })
        const failure = await failureTextOf(
          api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
        )
        // The build directory, the parent of TMPDIR, is the writable tree that holds the home directory.
        expect(failure).toContain(`holds the home directory ${home}, which a role may not write`)
        for (const name of STARTED_STATE) {
          expect(existsSync(join(stateRoot, sessionId, name))).toBe(false)
        }
      } finally {
        unbind()
      }
    })
  },
)
