/** `validate_plan` reads the settings of the caller's own checkout, which that caller can replace. */
import { afterEach, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { factoryConfigPath } from "@makina/core/config.ts"
import { NOT_REGULAR_FILE_CODE } from "@makina/core/fsBoundedRead.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { execution, validateToolFixture, writePlan } from "./pluginValidateFixture.ts"

const scratch = scratchDirectories("makina-plugin-validate-settings-")

/** Unload hook of the plugin instance the test set up. */
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
})

test("settings a session replaced with a FIFO make the approval check unavailable, never a call that hangs", async () => {
  const loaded = await validateToolFixture(scratch)
  ;({ dispose } = loaded)
  const { tool, root, sessionLocations } = loaded
  await writePlan(root, "0001-a")
  await commitAll(root, "chore: plan fixture")
  await mkdir(join(root, ".makina"), { recursive: true })
  expect((await sh(join(root, ".makina"), "mkfifo factory.toml")).code).toBe(0)
  sessionLocations["plan-author"] = root
  const call = tool.execute({ path: "docs/plans/0001-a", root }, execution("plan-author"))
  const result = JSON.parse((await within(call, "the validate_plan call")).content) as {
    ok: boolean
    readiness: { ok: boolean; issues: string[] }
  }
  expect(result.ok).toBe(true)
  expect(result.readiness).toMatchObject({
    ok: false,
    issues: [
      `approval check unavailable: ${factoryConfigPath(root)} is unreadable (${NOT_REGULAR_FILE_CODE})`,
    ],
  })
})
