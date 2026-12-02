import { expect, test } from "bun:test"
import { unsupportedHostRefusal } from "@makina/core/hostSupport.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { makinaHost } from "./pluginHooks.ts"

const fixture = scratchDirectories("makina-plugin-unsupported-host-")

test("the plugin refuses to start on Windows itself, registers nothing and disposes the host's sessions", async () => {
  const { host, registrations } = makinaHost({} as never, await fixture())
  let disposed = 0
  const sessions = {
    ...host.sessions,
    dispose: () => {
      disposed += 1
      return Promise.resolve()
    },
  }
  const refusal = unsupportedHostRefusal("windows")
  await expect(startMakina({ ...host, sessions }, { platform: "windows" })).rejects.toThrow(refusal)
  expect(refusal).toContain("install WSL 2")
  expect(registrations).toEqual([])
  expect(disposed).toBe(1)
})

test("the plugin refuses to start on a system makina was never run on", async () => {
  const { host, registrations } = makinaHost({} as never, await fixture())
  await expect(startMakina(host, { platform: "other" })).rejects.toThrow(
    "refused: makina runs on Linux, on macOS and on Windows under WSL 2, and this system is none of them",
  )
  expect(registrations).toEqual([])
})
