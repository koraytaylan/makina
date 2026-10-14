import { afterEach, expect, test } from "bun:test"
import { access, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { buildDirectory } from "../src/execution.ts"
import { pluginSessions } from "../src/pluginSessions.ts"
import { finishRoleSession, spawnSession } from "../src/sessions.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { repairSessionHarness } from "./repairHarness.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "makina-native-plugin-"))
  const native = repairSessionHarness(root)
  const context = {
    session: native.api,
    tool: {
      transform: (callback: (editor: unknown) => void) => {
        callback({ namespace: () => undefined, add: () => undefined })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as PluginContext
  const hooks = withPluginHooks(context)
  const isolated = await pluginSessions(hooks.context)
  const children: string[] = []
  cleanups.push(async () => {
    await Promise.all(children.map((id) => finishRoleSession(isolated.api, "parent", id)))
    await isolated.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    native,
    hooks,
    isolated,
    spawn: async (directory = root) => {
      await mkdir(directory, { recursive: true })
      const id = await spawnSession(isolated.api, {
        parentID: "parent",
        directory,
        title: "Role environment regression",
        agent: "build",
        model: "test/main",
        permissions: [],
      })
      children.push(id)
      return id
    },
  }
}

const ENV_PROBE = 'printf "%s|%s" "$TMPDIR" "$CARGO_TARGET_DIR"'

test("a native plugin without session.environment starts roles and isolates real shell subprocesses", async () => {
  const h = await fixture()
  expect("environment" in h.native.api).toBe(false)
  const id = await h.spawn()
  const result = await h.hooks.shell(id, ENV_PROBE)
  const [scratch, target] = result.content.split("|")
  expect(target).toBe(join(buildDirectory(h.root), "target"))
  expect(scratch).toStartWith(buildDirectory(h.root))
  await access(scratch)
  await finishRoleSession(h.isolated.api, "parent", id)
  await expect(access(scratch)).rejects.toThrow()
  const after = await h.hooks.shell(id, ENV_PROBE)
  expect(after.content).toBe(`${process.env.TMPDIR ?? ""}|${process.env.CARGO_TARGET_DIR ?? ""}`)
})

test("concurrent roles at the same checkout keep distinct scratch spaces without changing unrelated shell environments", async () => {
  const h = await fixture()
  const first = await h.spawn()
  const second = await h.spawn()
  const baseline = { TMPDIR: process.env.TMPDIR, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR }
  const results = await Promise.all([
    h.hooks.shell(first, ENV_PROBE),
    h.hooks.shell(second, ENV_PROBE),
    h.hooks.shell("unrelated-session", ENV_PROBE),
  ])
  expect(results[0]?.content.split("|")[0]).not.toBe(results[1]?.content.split("|")[0])
  expect(results[2]?.content).toBe(`${baseline.TMPDIR ?? ""}|${baseline.CARGO_TARGET_DIR ?? ""}`)
  expect(process.env.TMPDIR).toBe(baseline.TMPDIR)
  expect(process.env.CARGO_TARGET_DIR).toBe(baseline.CARGO_TARGET_DIR)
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
  const scratch = before.content.split("|")[0]!
  h.native.interrupt.mockRejectedValueOnce(new Error("interruption unavailable"))
  await expect(finishRoleSession(h.isolated.api, "parent", id)).rejects.toThrow()
  await access(scratch)
  expect((await h.hooks.shell(id, ENV_PROBE)).content).toBe(before.content)
  await finishRoleSession(h.isolated.api, "parent", id)
  await expect(access(scratch)).rejects.toThrow()
})

test("failed tool-hook registration removes the shell hook instead of leaving a partial adapter", async () => {
  let disposed = 0
  const context = {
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
})
