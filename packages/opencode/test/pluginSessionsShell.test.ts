import { afterEach, expect, test } from "bun:test"
import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import { applyFactoryConfig, parseFactoryConfig } from "@makina/core/config.ts"
import { buildDirectory } from "@makina/core/execution.ts"
import { CARGO_TARGET_DIR_KEY, SESSION_ID_FIELD, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { required } from "@makina/core/test/required.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import type { Gate } from "@makina/core/types.ts"
import { unapprovedGateError } from "@makina/core/verification.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { pluginSessions } from "../src/pluginSessions.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { pluginSessionsFixture } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

const ENV_PROBE = 'printf "%s|%s" "$TMPDIR" "$CARGO_TARGET_DIR"'

test("architect exemption permits real shell diagnostics and heavyweight gates without exempting workers", async () => {
  const h = await fixture()
  const gates: Gate[] = [{ name: "heavy", command: "printf heavy-proof", scope: "integration" }]
  const architect = await h.spawn(h.root, gates, true)
  const worker = await h.spawn(h.root, [])
  const result = await h.hooks.shell(architect, ENV_PROBE)
  expect(result.content.split("|")[1]).toBe(join(buildDirectory(h.root), "target"))
  const execution = {
    [SESSION_ID_FIELD]: architect,
    signal: new AbortController().signal,
  } as ToolContext
  expect(
    (await required(h.tools.get("verify"), "h tools get verify").execute({}, execution)).content,
  ).toContain("heavy")
  expect(
    (
      await required(h.tools.get("verify"), "h tools get verify").execute(
        { name: "heavy" },
        execution,
      )
    ).content,
  ).toContain("heavy-proof")
  await expect(h.hooks.shell(worker, "true")).rejects.toThrow("cannot run raw shell")
  const refused = await required(h.tools.get("verify"), "h tools get verify").execute(
    { name: "heavy" },
    { ...execution, [SESSION_ID_FIELD]: worker } as ToolContext,
  )
  expect(JSON.parse(String(refused.content))).toEqual({
    ok: false,
    error: unapprovedGateError("heavy", []),
  })
})

test("concurrent roles at the same checkout keep distinct scratch spaces without changing unrelated shell environments", async () => {
  const h = await fixture()
  const first = await h.spawn()
  const second = await h.spawn()
  const baseline = {
    [TMPDIR_KEY]: hostEnvironment().TMPDIR,
    [CARGO_TARGET_DIR_KEY]: hostEnvironment().CARGO_TARGET_DIR,
  }
  const results = await Promise.all([
    h.hooks.shell(first, ENV_PROBE),
    h.hooks.shell(second, ENV_PROBE),
    h.hooks.shell("unrelated-session", ENV_PROBE),
  ])
  expect(results[0]?.content.split("|")[0]).not.toBe(results[1]?.content.split("|")[0])
  expect(results[2]?.content).toBe(`${baseline.TMPDIR ?? ""}|${baseline.CARGO_TARGET_DIR ?? ""}`)
  expect(hostEnvironment().TMPDIR).toBe(baseline.TMPDIR)
  expect(hostEnvironment().CARGO_TARGET_DIR).toBe(baseline.CARGO_TARGET_DIR)
})

test("a role's shell never holds a variable the settings name for a service, while another session's shell still does", async () => {
  const secret = "MAKINA_OPENCODE_SHELL_TEST_GITLAB_TOKEN"
  const unrelated = "MAKINA_OPENCODE_SHELL_TEST_UNRELATED"
  applyFactoryConfig(parseFactoryConfig(`[gitlab]\ntoken_env = "${secret}"\n`))
  const h = await fixture()
  const id = await h.spawn()
  const probe = `printf '%s|%s' "\${${secret}-unset}" "\${${unrelated}-unset}"`
  const [role, other] = await withEnv({ [secret]: "test-token", [unrelated]: "kept" }, () =>
    Promise.all([h.hooks.shell(id, probe), h.hooks.shell("unrelated-session", probe)]),
  )
  expect(role.content).toBe("unset|kept")
  expect(other.content).toBe("test-token|kept")
})

test("role environment registrations are visible to the child's location plugin without rewriting shell input", async () => {
  const h = await fixture()
  const childLocation = withPluginHooks(h.hooks.context)
  const childAdapter = await pluginSessions(childLocation.context)
  cleanups.push(childAdapter.dispose)
  const id = await h.spawn()
  const result = await childLocation.shell(id, ENV_PROBE)
  expect(result.content.split("|")[1]).toBe(join(buildDirectory(h.root), "target"))
  expect(childLocation.environments.at(-1)?.variables.CARGO_TARGET_DIR).toBe(
    join(buildDirectory(h.root), "target"),
  )
})

test("an unconfirmed worker interruption retains its environment until the role is actually stopped", async () => {
  const h = await fixture()
  const id = await h.spawn()
  const before = await h.hooks.shell(id, ENV_PROBE)
  const scratch = required(before.content.split("|")[0], "before content split 0")
  h.native.interrupt.mockRejectedValueOnce(new Error("interruption unavailable"))
  await expect(finishRoleSession(h.isolated.api, "parent", id)).rejects.toThrow()
  await access(scratch)
  expect((await h.hooks.shell(id, ENV_PROBE)).content).toBe(before.content)
  await finishRoleSession(h.isolated.api, "parent", id)
  await expect(access(scratch)).rejects.toThrow()
})

test("failed tool-hook registration removes the shell hook instead of leaving a partial adapter", async () => {
  let disposed = 0
  let admissionDisposed = false
  const context = {
    session: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            admissionDisposed = true
            return Promise.resolve()
          },
        }),
    },
    shell: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            disposed += 1
            return Promise.resolve()
          },
        }),
    },
    tool: { transform: () => Promise.reject(new Error("tool registration failed")) },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("tool registration failed")
  expect(disposed).toBe(1)
  expect(admissionDisposed).toBe(true)
})

test("failed admission-hook registration disposes the existing shell hook", async () => {
  let disposed = false
  const context = {
    shell: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            disposed = true
            return Promise.resolve()
          },
        }),
    },
    session: { hook: () => Promise.reject(new Error("admission hook unavailable")) },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("admission hook unavailable")
  expect(disposed).toBe(true)
})

test("a role in a linked checkout finds host configuration held where its sandbox cannot hold an absent name, and nothing left behind once its command ends", async () => {
  const h = await fixture()
  const checkout = join(h.root, "linked-role")
  await gitOk(h.root, ["worktree", "add", "-q", "--detach", checkout])
  const id = await h.spawn(checkout)
  const seen = await h.hooks.shell(id, "ls -A", checkout)
  const names = seen.content.split("\n")
  // Bubblewrap binds only what exists, so the host makes the directories before the role's session exists and the
  // two settings files for the command; Seatbelt names a path and needs neither.
  for (const name of [".opencode", ".claude", ".agents", "opencode.json", "opencode.jsonc"]) {
    expect(names.includes(name)).toBe(bySandbox(true, false))
  }
  const after = await readdir(checkout)
  expect(after).not.toContain("opencode.json")
  expect(after).not.toContain("opencode.jsonc")
  expect(after.includes(".opencode")).toBe(bySandbox(true, false))
})
