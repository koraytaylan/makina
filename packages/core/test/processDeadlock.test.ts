import { expect, test } from "bun:test"
import {
  contextSwitchCounts,
  threadCpuTicks,
  threadProgressFingerprint,
} from "../src/processDeadlock.ts"

const FUTEX = 202

test("threadProgressFingerprint detects context-switch progress without schedstat and fails closed on malformed proc text", () => {
  const syscallLine = `${FUTEX} 0x7f00 0x189 0x0 0x0 0x0 0xffffffff 0x7ff0 0x7ff1`
  const statText = "123 (worker (pool)) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 2 0 100 0 0"
  const statusOne = "Name:\tworker\nvoluntary_ctxt_switches:\t10\nnonvoluntary_ctxt_switches:\t2\n"
  const statusTwo = "Name:\tworker\nvoluntary_ctxt_switches:\t11\nnonvoluntary_ctxt_switches:\t2\n"
  const fp1 = threadProgressFingerprint({
    tid: "123",
    syscallLine,
    statusText: statusOne,
    statText,
    futex: FUTEX,
  })
  const fp2 = threadProgressFingerprint({
    tid: "123",
    syscallLine,
    statusText: statusTwo,
    statText,
    futex: FUTEX,
  })
  expect(fp1).toBe("123:0x7f00:0x7ff1:10:2:0:0")
  expect(fp2).toBe("123:0x7f00:0x7ff1:11:2:0:0")
  expect(fp1).not.toBe(fp2)
  expect(
    threadProgressFingerprint({
      tid: "123",
      syscallLine,
      statusText: "Name:\tworker\n",
      statText,
      futex: FUTEX,
    }),
  ).toBeUndefined()
  expect(threadCpuTicks(statText)).toEqual({ utime: "0", stime: "0" })
  expect(threadCpuTicks("123 (bad")).toBeUndefined()
  expect(contextSwitchCounts(statusOne)).toEqual({ voluntary: "10", nonvoluntary: "2" })
})
