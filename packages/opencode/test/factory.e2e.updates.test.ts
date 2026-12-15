/**
 * A whole run of a plan that intake planned from a tracker item: the item is told of each task once
 * it has landed, in its implementer's own words where the report held an update, and of the request.
 */

import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { saveIntakeRecord } from "@makina/core/intakeRecord.ts"
import { SHA256_OID_LENGTH } from "@makina/core/test/checkpointFixtures.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import {
  DELIVERY_REPOSITORY,
  DELIVERY_TOKEN,
  DELIVERY_TOKEN_VARIABLE,
  deliveryHarness,
} from "./factoryDeliveryE2e.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const SLUG = "0001-add-math-module"
const UPDATE = "The math module can now add and multiply numbers."
const VERIFIED = "It passed its checks and an independent review."

test(
  "a run of a plan taken from an issue tells the issue of every landed task and of its request, and no role learns where",
  async () => {
    const prompts: string[] = []
    const h = await deliveryHarness(
      "updates",
      {
        develop: async ({ prompt }) => {
          prompts.push(prompt)
          const summary = await devWork(prompt)
          if (prompt.includes("# Task 0101-add-math-functions")) {
            return completeReport(summary, UPDATE)
          }
          return summary
        },
      },
      { secondTask: true },
    )
    try {
      const issue = h.github.addIssue({ title: "A math module", labels: ["makina"] })
      const url = `${h.github.url}/${DELIVERY_REPOSITORY}/issues/${issue}`
      h.config.source = { kind: "github", approve: "manual", labels: ["makina"] }
      await saveIntakeRecord(h.root, {
        ...trackerTarget("github", h.github.url, DELIVERY_REPOSITORY),
        key: String(issue),
        url,
        title: "A math module",
        digest: "a".repeat(SHA256_OID_LENGTH),
        state: "approved",
        attempts: 1,
        branch: "plans/taken-item",
        plans: [SLUG],
      })
      const report = await withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () => h.run())
      const request = `${h.github.url}/${DELIVERY_REPOSITORY}/pull/${issue + 1}`
      expect(report).toContain(`pull request ${request} opened`)
      expect(h.github.comments(issue).map((comment) => comment.body)).toEqual([
        `A task of plan ${SLUG} is done (1 of 2): Add math functions to mathmod\n\n${VERIFIED} Its implementer's note: ${UPDATE}`,
        `A task of plan ${SLUG} is done (2 of 2): Add negate() to mathops\n\n${VERIFIED}`,
        `Plan ${SLUG} is delivered as the pull request ${request}. It lands on main when that request is merged.`,
      ])
      const checkpoint = await loadCheckpoint(h.root, SLUG)
      const tasks = Object.values(checkpoint?.tasks ?? {})
      expect(tasks.map((task) => task.followersTold)).toEqual([true, true])
      expect(tasks.map((task) => task.update)).toEqual([UPDATE, undefined])
      // The implementer is asked for an update and is never told who reads it or where.
      expect(prompts.length).toBeGreaterThan(0)
      expect(prompts.every((prompt) => prompt.includes('optional "update"'))).toBe(true)
      expect(prompts.join("\n")).not.toContain(url)
      expect(prompts.join("\n")).not.toContain("GitHub")
      expect(h.logs.join("\n")).not.toContain("was not told")
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
