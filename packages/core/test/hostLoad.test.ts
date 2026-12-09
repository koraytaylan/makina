import { describe, expect, test } from "bun:test"
import { macMemoryOf, parseMeminfo, readHostLoad } from "../src/hostLoad.ts"
import { hostPlatform } from "../src/hostPlatform.ts"
import type { ProgramRun } from "../src/runProgram.ts"
import { pollUntil } from "./timing.ts"

/** Further reads of the machine's memory after one that failed, each of which may block until its own deadline. */
const SYSCTL_RETRIES = { attempts: 3, intervalMs: 100 }
/** Room for every read of {@link SYSCTL_RETRIES} to run to its deadline. */
const SYSCTL_TEST_TIMEOUT_MS = 15_000
/** The shares the fixtures below read as. */
const SHARES = { half: 0.5, quarter: 0.25, ninetyThree: 0.93 } as const

/** A `sysctl` run that printed `stdout` and exited `code`. */
function sysctl(stdout: string, code = 0): ProgramRun {
  return { ended: "exited", code, stdout, stderr: "" }
}

test("Linux memory reads as the share the kernel counts available and the share of swap in use", () => {
  const meminfo = [
    "MemTotal:       16000000 kB",
    "MemFree:         1000000 kB",
    "MemAvailable:    8000000 kB",
    "SwapTotal:       4000000 kB",
    "SwapFree:        3000000 kB",
  ].join("\n")
  expect(parseMeminfo(meminfo)).toEqual({ available: SHARES.half, swapUsed: SHARES.quarter })
})

test("macOS memory reads as the kernel's memory level and the share of swap in use", () => {
  expect(
    macMemoryOf(sysctl("93\ntotal = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n")),
  ).toEqual({ available: SHARES.ninetyThree, swapUsed: SHARES.quarter })
  // No swap configured: none is in use.
  expect(
    macMemoryOf(sysctl("93\ntotal = 0.00M  used = 0.00M  free = 0.00M  (encrypted)\n")),
  ).toEqual({ available: SHARES.ninetyThree, swapUsed: 0 })
})

test("a macOS memory reading that failed or does not parse is no reading, never a guess", () => {
  const swap = "total = 0.00M  used = 0.00M  free = 0.00M\n"
  expect(
    macMemoryOf({ ended: "failed", reason: "/usr/sbin/sysctl gave no answer" }),
  ).toBeUndefined()
  expect(macMemoryOf(sysctl(`93\n${swap}`, 1))).toBeUndefined()
  expect(macMemoryOf(sysctl(""))).toBeUndefined()
  expect(macMemoryOf(sysctl("93\n"))).toBeUndefined()
  expect(macMemoryOf(sysctl(`high\n${swap}`))).toBeUndefined()
  expect(macMemoryOf(sysctl(`101\n${swap}`))).toBeUndefined()
  expect(macMemoryOf(sysctl("93\ntotal = 2.00G  used = 1.00G  free = 1.00G\n"))).toBeUndefined()
})

describe.skipIf(hostPlatform() !== "macos")("on macOS", () => {
  test(
    "the machine's memory is read from sysctl",
    async () => {
      let load: ReturnType<typeof readHostLoad>
      // A loaded machine may answer one read past its deadline; another read is asked for then.
      const read = await pollUntil(() => {
        load = readHostLoad()
        return load !== undefined
      }, SYSCTL_RETRIES)
      expect(read).toBe(true)
      expect(load?.memoryAvailable).toBeGreaterThan(0)
      expect(load?.memoryAvailable).toBeLessThanOrEqual(1)
      expect(load?.cpuCount).toBeGreaterThanOrEqual(1)
    },
    SYSCTL_TEST_TIMEOUT_MS,
  )
})
