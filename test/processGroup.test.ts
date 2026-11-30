import { expect, test as it } from "bun:test"
import { spawn } from "node:child_process"
import { processGroupAlive, signalProcessGroup } from "../src/processGroup.ts"

/** A pid no process holds: the group it would name is empty. */
const EMPTY_GROUP_PID = 2_147_483_646

it("a detached group is alive until it is killed, then reports empty", async () => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
  const { pid } = child
  if (pid === undefined) {
    throw new Error("sleep did not start")
  }
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  expect(processGroupAlive(pid)).toBe(true)
  expect(signalProcessGroup(pid, "SIGKILL")).toBeUndefined()
  await exited
  expect(processGroupAlive(pid)).toBe(false)
})

it("signalling an empty group is success, and the group is reported absent", () => {
  expect(signalProcessGroup(EMPTY_GROUP_PID, "SIGKILL")).toBeUndefined()
  expect(processGroupAlive(EMPTY_GROUP_PID)).toBe(false)
})
