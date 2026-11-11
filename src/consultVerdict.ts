import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { structuredReply } from "./structuredReply.ts"

/** An architect's one-shot answer on a developer's failed attempt: a path a developer can take, or none. */
type ConsultVerdict =
  | { verdict: "VIABLE"; direction: string }
  | { verdict: "BLOCKED"; reason: string }

/** The reply's text key a verdict carries, and no other key. */
function verdictTextKey(verdict: "VIABLE" | "BLOCKED"): "direction" | "reason" {
  if (verdict === "VIABLE") {
    return "direction"
  }
  return "reason"
}

/**
 * Parse only a complete consultation verdict: one JSON object whose `verdict` is `VIABLE` with a
 * `direction` or `BLOCKED` with a `reason`, each non-empty and alone beside it. Anything else,
 * including an unknown key, is no verdict, so an off-schema reply never reads as a viable path.
 */
function parseConsultVerdict(text: string): ConsultVerdict | null {
  const raw = structuredReply(text)
  if (!raw) {
    return null
  }
  const { verdict } = raw
  if (verdict !== "VIABLE" && verdict !== "BLOCKED") {
    return null
  }
  const key = verdictTextKey(verdict)
  const detail = raw[key]
  if (
    typeof detail !== "string" ||
    detail.trim() === "" ||
    Object.keys(raw).some((name) => name !== "verdict" && name !== key)
  ) {
    return null
  }
  const bounded = excerpt(detail.trim(), MAX_ROLE_SUMMARY_CHARACTERS)
  if (verdict === "VIABLE") {
    return { verdict, direction: bounded }
  }
  return { verdict, reason: bounded }
}

export type { ConsultVerdict }
export { parseConsultVerdict }
