/** The offline planning fake's architect reviewer: review replies, their control-selected shapes and format corrections. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  EMPTY_PLANNING_REVIEW,
  type FakeSession,
  type PlanningApiState,
} from "./planningApiState.ts"

/** Reviewer reply shapes selected by test controls, in priority order. */
const REVIEW_FORMATS: [string, (reply: string) => string][] = [
  ["majorSeverityReview", (reply) => reply.replace('"severity":"medium"', '"severity":"major"')],
  [
    "unnumberedPlanReview",
    (reply) => reply.replace('"plan":"0001-math-core"', '"plan":"math-core"'),
  ],
  ["rawRejectionReview", () => "REJECT — blocking findings remain."],
  ["repairableReview", () => "ACCEPT — zero blocking findings."],
  [
    "missingFindingsField",
    (reply) => {
      const review = JSON.parse(reply)
      let choice4: "ACCEPT" | "REJECT"
      if (review.findings.length > 0) {
        choice4 = "REJECT"
      } else {
        choice4 = "ACCEPT"
      }
      return JSON.stringify({
        verdict: choice4,
        recordedFindings: review.findings,
      })
    },
  ],
  ["ambiguousReview", (reply) => `${reply}\n${JSON.stringify({ findings: [null] })}`],
  [
    "braceProseReview",
    (reply) =>
      `\`\`\`json\n${reply}\n\`\`\`\nVerified theme.text.feedback.{error,warning,success,info}.base.`,
  ],
  ["fencedReview", (reply) => `\`\`\`json\n${reply}\n\`\`\``],
  ["proseReview", (reply) => `Review complete.\n${reply}\nEnd of review.`],
]

async function correctReviewReply(api: PlanningApiState, session: FakeSession): Promise<string> {
  api.correctionStarted?.()
  await api.holdCorrection?.()
  if (api.controls.has("malformedReview")) {
    return "ACCEPT"
  }
  if (api.controls.has("mutateCorrection")) {
    await writeFile(
      join(session.directory, "docs/plans/0001-math-core/STATUS.md"),
      "mutated during format correction",
    )
  }
  if (api.controls.has("changeReviewDecision")) {
    return EMPTY_PLANNING_REVIEW
  }
  const payload = api.reviewPayloads.get(session.id) ?? EMPTY_PLANNING_REVIEW
  if (api.controls.has("missingFindingsField")) {
    const review = JSON.parse(payload)
    let choice: "ACCEPT" | "REJECT"
    if (review.findings.length > 0) {
      choice = "REJECT"
    } else {
      choice = "ACCEPT"
    }
    return JSON.stringify({
      verdict: choice,
      recordedFindings: review.findings,
      findings: review.findings,
    })
  }
  return payload
}

/** Whether the fake's controls have this review reject. */
function rejects(api: PlanningApiState, integration: boolean): boolean {
  if (integration && api.controls.has("rejectIntegrationAlways")) {
    return true
  }
  return (
    api.controls.has("failReview") ||
    api.controls.has((integration && "rejectIntegrationOnce") || "rejectPlanOnce")
  )
}

async function reviewReply(api: PlanningApiState, session: FakeSession): Promise<string> {
  if (api.controls.has("mutateReview")) {
    await writeFile(
      join(session.directory, "docs", "plans", "0001-math-core", "STATUS.md"),
      "mutated",
    )
  }
  if (api.controls.has("malformedReview")) {
    return "ACCEPT"
  }
  const integration = session.title.includes("plan integration")
  // A plan review that rejects twice, with a different finding each time.
  let twice = ""
  if (!integration && api.controls.delete("rejectPlanTwice")) {
    api.controls.add("rejectPlanSecond")
    twice = "Clarify the public addition interface."
  } else if (!integration && api.controls.delete("rejectPlanSecond")) {
    twice = "Name the rounding rule in every task packet."
  }
  const reject = twice !== "" || rejects(api, integration)
  let choice2: "rejectIntegrationOnce" | "rejectPlanOnce"
  if (integration) {
    choice2 = "rejectIntegrationOnce"
  } else {
    choice2 = "rejectPlanOnce"
  }
  api.controls.delete(choice2)
  let choice3: { severity: string; plan: string; message: string }[]
  if (reject) {
    choice3 = [
      {
        severity: "medium",
        plan: "0001-math-core",
        message: twice || "Clarify the public addition interface.",
      },
    ]
  } else {
    choice3 = []
  }
  const reply = JSON.stringify({
    findings: choice3,
  })
  api.reviewPayloads.set(session.id, reply)
  const format = REVIEW_FORMATS.find(([mode]) => api.controls.has(mode))
  if (format) {
    return format[1](reply)
  }
  return reply
}

export { correctReviewReply, reviewReply }
