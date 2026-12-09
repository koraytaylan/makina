import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { realpath } from "node:fs/promises"
import { hostPlatform } from "../src/hostPlatform.ts"
import {
  isPlainLsofPath,
  lsofRunDirectories,
  parseLsofDirectories,
  workingDirectories,
} from "../src/lsofDirectories.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-lsof-")

/** How long a listing of every process may take on a loaded machine. */
const LSOF_LISTING_BOUND_MS = 15_000
/** The listing's bound and the fixture's start and end. */
const LSOF_TEST_TIMEOUT_MS = 20_000
/** The pids of the listing fixture. */
const PIDS = { work: 41, root: 7, spaced: 903 } as const

test("an lsof listing gives each pid its working directory", () => {
  const listing = `p${PIDS.work}\nfcwd\nn/Users/someone/work\np${PIDS.root}\nfcwd\nn/\np${PIDS.spaced}\nfcwd\nn/tmp/a b\n`
  expect(parseLsofDirectories(listing)).toEqual(
    new Map<number, string>([
      [PIDS.work, "/Users/someone/work"],
      [PIDS.root, "/"],
      [PIDS.spaced, "/tmp/a b"],
    ]),
  )
  expect(parseLsofDirectories("")).toEqual(new Map())
})

test("an lsof listing with a line it cannot place is unreadable, never read in part", () => {
  expect(parseLsofDirectories("n/orphan\np1\nfcwd\nn/\n")).toBeUndefined()
  expect(parseLsofDirectories("pabc\nfcwd\nn/\n")).toBeUndefined()
  expect(parseLsofDirectories("p1\nfcwd\nt/unexpected\n")).toBeUndefined()
  expect(parseLsofDirectories("p1\nfcwd\nn/\nlsof: WARNING: something\n")).toBeUndefined()
})

test("an lsof run that failed, exited otherwise than 0 or printed what does not parse is refused", () => {
  const cannotList = "the working directories could not be listed"
  expect(() =>
    lsofRunDirectories({ ended: "failed", reason: "/usr/sbin/lsof gave no answer" }),
  ).toThrow(`${cannotList}: /usr/sbin/lsof gave no answer`)
  expect(() =>
    lsofRunDirectories({ ended: "exited", code: 1, stdout: "", stderr: "lsof: no access\n" }),
  ).toThrow(`${cannotList}: lsof exited 1: lsof: no access`)
  expect(() =>
    lsofRunDirectories({ ended: "exited", code: 0, stdout: "garbage\n", stderr: "" }),
  ).toThrow("the working directories lsof listed cannot be read")
  expect(
    lsofRunDirectories({ ended: "exited", code: 0, stdout: "p1\nfcwd\nn/\n", stderr: "" }),
  ).toEqual(new Map([[1, "/"]]))
})

test("only a printable ASCII path without a backslash or caret is compared with lsof's names", () => {
  expect(isPlainLsofPath("/Users/someone/work/a b-c_d.e~f[g]")).toBe(true)
  expect(isPlainLsofPath("/Users/some\\one")).toBe(false)
  expect(isPlainLsofPath("/Users/some^one")).toBe(false)
  expect(isPlainLsofPath("/Users/sömeone")).toBe(false)
  expect(isPlainLsofPath("/Users/some\none")).toBe(false)
  expect(isPlainLsofPath("/Users/some\tone")).toBe(false)
})

describe.skipIf(hostPlatform() !== "macos")("on macOS", () => {
  test(
    "lsof lists the working directory of a process of this user",
    async () => {
      const directory = await realpath(await scratch())
      const child = spawn("/bin/sleep", ["30"], { cwd: directory, stdio: "ignore" })
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      try {
        const directories = await within(
          workingDirectories(),
          "the lsof listing",
          LSOF_LISTING_BOUND_MS,
        )
        expect(directories.get(child.pid ?? 0)).toBe(directory)
      } finally {
        child.kill("SIGKILL")
        await within(exited, "the sleeper to exit")
      }
    },
    LSOF_TEST_TIMEOUT_MS,
  )
})
