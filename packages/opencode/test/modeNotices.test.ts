import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { deliveredRun, SHORT_POLL_MS, startWatch, stopWatch, WATCH_POLLS } from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const BROKEN_SLUG = "0002-broken"
const PASSES = 3

test.each([
  ["left plan", "is left for you"],
  ["target", `implementing ${BROKEN_SLUG}`],
])("auto mode attempts the next plan while its %s notice is pending", async (_when, match) => {
  await repository()
  await cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${BROKEN_SLUG}`), {
    recursive: true,
  })
  await writeFile(
    join(root, `docs/plans/${BROKEN_SLUG}/tasks/0101-result.md`),
    "# no frontmatter\n",
  )
  await commitAll(root, "chore: add the next plan")
  await deliveredRun("stopped", 0, RESULT_SLUG, true)
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  const deliver = api.synthetic.bind(api)
  const held = Promise.withResolvers<unknown>()
  let signal: AbortSignal | undefined
  api.synthetic = (input, options) => {
    if (String(input.description).includes(match)) {
      signal = options?.signal
      return held.promise
    }
    return deliver(input)
  }
  try {
    await implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
    await api.waitForNoticeContaining(`could not start ${BROKEN_SLUG}`)
    expect(signal).toBeDefined()
    await api.waitForNoticeContaining("Makina auto mode finished")
    expect(signal?.aborted).toBe(true)
  } finally {
    held.resolve({})
  }
})

test("watch batches closed plans, starts eligible work while delivery is pending and retries a failed batch once", async () => {
  await repository()
  await deliveredRun("stopped", 0, RESULT_SLUG, true)
  const third = "0003-other"
  await Promise.all(
    [BROKEN_SLUG, third].map((slug) =>
      cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${slug}`), {
        recursive: true,
      }),
    ),
  )
  await commitAll(root, "chore: add plans")
  await deliveredRun("stopped", 0, BROKEN_SLUG, true)
  const pending = Promise.withResolvers<void>()
  const batches: string[] = []
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS }, {}, (text) => {
    if (!text.includes("is left for you")) {
      return Promise.resolve()
    }
    batches.push(text)
    if (batches.length === 1) {
      return pending.promise
    }
    return Promise.resolve()
  })
  try {
    expect(await pollUntil(() => probe.starts.includes(third), WATCH_POLLS)).toBe(true)
    expect(batches).toHaveLength(1)
    expect(batches[0]).toContain(RESULT_SLUG)
    expect(batches[0]).toContain(BROKEN_SLUG)
    pending.reject(new Error("notice delivery unavailable"))
    expect(await pollUntil(() => batches.length === 2, WATCH_POLLS)).toBe(true)
    expect(batches[1]).toBe(batches[0])
    const later = probe.waits + PASSES
    expect(await pollUntil(() => probe.waits >= later, WATCH_POLLS)).toBe(true)
    expect(batches).toHaveLength(2)
    expect(probe.starts).toEqual([third])
  } finally {
    pending.resolve()
    await stopWatch(probe)
  }
})
