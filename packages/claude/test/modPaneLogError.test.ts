/**
 * Tests that `readOpenDetails` isolates thrown detail-tab read errors to the failing tab without
 * failing sibling detail tabs or clobbering their loaded content.
 */

import { expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import {
  closeTaskDetail,
  openTaskDetail,
  paneLogState,
  paneTaskKey,
  readOpenDetails,
} from "../src/modPaneLog.ts"
import { encodePaneLogPage, paneLogRequest } from "../src/paneTaskLogModel.ts"
import { forgetPaneHolder } from "./claudeDashboardPaneFixtures.ts"

const PLAN = "0001-detail-error"
const DIGEST_HEX_LENGTH = 64

test("readOpenDetails contains a thrown detail error inside the failing tab without breaking sibling tabs", async () => {
  const failingRef = { plan: PLAN, task: "T1" }
  const refusedRef = { plan: PLAN, task: "T3" }
  const healthyRef = { plan: PLAN, task: "T2" }
  const healthyArgs = paneLogRequest({ ...healthyRef, start: 0 })
  try {
    openTaskDetail(failingRef)
    openTaskDetail(refusedRef)
    openTaskDetail(healthyRef)
    await readOpenDetails((args) => {
      if (args.includes("T1")) {
        return Promise.reject(new Error("raw internal error"))
      }
      if (args.includes("T3")) {
        return Promise.reject(new Error(asRefusal("transport broken")))
      }
      expect(args).toBe(healthyArgs)
      return Promise.resolve({
        ok: true,
        text: encodePaneLogPage({
          digest: "b".repeat(DIGEST_HEX_LENGTH),
          total: 1,
          start: 0,
          lines: [{ kind: "stage", text: "develop" }],
        }),
      })
    })
    expect(paneLogState().logs.get(paneTaskKey(failingRef))).toBe("an unexpected error occurred")
    expect(paneLogState().logs.get(paneTaskKey(refusedRef))).toBe("transport broken")
    expect(paneLogState().logs.get(paneTaskKey(healthyRef))).toMatchObject({
      lines: [{ kind: "stage", text: "develop" }],
    })
  } finally {
    closeTaskDetail(paneTaskKey(failingRef))
    closeTaskDetail(paneTaskKey(refusedRef))
    closeTaskDetail(paneTaskKey(healthyRef))
    forgetPaneHolder()
  }
})
