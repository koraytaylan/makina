import { expect, test } from "bun:test"
import {
  createCallAdmission,
  MAX_BRIDGE_CALLS_IN_FLIGHT,
  MAX_CORE_CALLS_IN_FLIGHT,
  MAX_POLL_CALLS_IN_FLIGHT,
} from "../src/claude/callAdmission.ts"

const CORE_LIMIT = MAX_CORE_CALLS_IN_FLIGHT
const POLL_LIMIT = MAX_POLL_CALLS_IN_FLIGHT

test("a full core lane refuses the next core call, while bridge replies and status still pass", () => {
  const admission = createCallAdmission()
  const releases = Array.from({ length: CORE_LIMIT }, () => admission.admit("makina_plan"))
  expect(releases.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit("makina_implement")).toBeUndefined()
  expect(admission.admit("host_reply")).toBeFunction()
  expect(admission.admit("host_status")).toBeFunction()
})

test("a poll lane admits host_poll calls up to its own limit, apart from the core lane", () => {
  const admission = createCallAdmission()
  const polls = Array.from({ length: POLL_LIMIT }, () => admission.admit("host_poll"))
  expect(polls.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit("host_poll")).toBeUndefined()
  expect(admission.admit("makina_plan")).toBeFunction()
})

test("a full bridge lane refuses the next bridge reply rather than queueing it", () => {
  const admission = createCallAdmission()
  const replies = Array.from({ length: MAX_BRIDGE_CALLS_IN_FLIGHT }, () =>
    admission.admit("host_reply"),
  )
  expect(replies.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit("host_reply")).toBeUndefined()
  expect(admission.admit("host_poll")).toBeFunction()
})

test("releasing a call frees its slot once, and a repeated release frees nothing more", () => {
  const admission = createCallAdmission()
  const first = admission.admit("makina_plan")
  for (let index = 1; index < CORE_LIMIT; index += 1) {
    admission.admit("makina_plan")
  }
  expect(admission.admit("makina_plan")).toBeUndefined()
  first?.()
  first?.()
  expect(admission.admit("makina_plan")).toBeFunction()
  expect(admission.admit("makina_plan")).toBeUndefined()
})
