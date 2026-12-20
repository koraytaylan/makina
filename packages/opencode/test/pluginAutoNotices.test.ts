import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  invokeAuto,
  noticeTexts,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a failed initial progress notice still lets auto mode select and attempt its plan", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api, false)
  const deliver = api.synthetic.bind(api)
  let failed = false
  api.synthetic = (input) => {
    if (String(input.description).includes("reading the plans to choose the first")) {
      failed = true
      return Promise.reject(new Error("notice delivery unavailable"))
    }
    return deliver(input)
  }
  await invokeAuto(implement)
  expect(failed).toBe(true)
  expect(api.lastNotice()).toContain("Makina auto mode started")
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toContain("1 plan attempted")
})

test("a stalled scan notice and a lost start acknowledgement never turn a start into a refusal", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api, false)
  const deliver = api.synthetic.bind(api)
  const stalled = Promise.withResolvers<unknown>()
  let lost = false
  api.synthetic = (input) => {
    const text = String(input.description)
    if (text.includes("reading the plans to choose")) {
      return stalled.promise
    }
    if (text.includes("Makina auto mode started")) {
      lost = true
      return Promise.reject(new Error("acknowledgement unavailable"))
    }
    return deliver(input)
  }
  try {
    await invokeAuto(implement)
    await api.waitForNoticeContaining("Makina auto mode finished")
    expect(lost).toBe(true)
    expect(noticeTexts(api).some((text) => text.includes("auto mode refused"))).toBe(false)
  } finally {
    stalled.resolve({})
  }
})
