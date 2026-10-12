import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { isGitRepo } from "./git.ts"
import { AUTHOR_RULES, authorPacket } from "./prompts.ts"
import { promptAndExtract, spawnSession, type SessionApi } from "./sessions.ts"

export interface AuthorDeps {
  api: SessionApi
  permission: { rules(input: { sessionID: string; permissions: Array<{ action: string; resource: string; effect: string }> }): Promise<unknown> }
  root: string
  invokingSessionID: string
  objective: string
  /** `provider/model` for the authoring session; unset → inherit the default. */
  model?: string
  /** User-visible progress: a synthetic note in the invoking chat plus the server log. */
  note: (message: string) => void
}

/** Existing plan directory names under docs/plans/. */
export async function existingPlans(root: string): Promise<string[]> {
  const plansDir = join(root, "docs", "plans")
  try {
    return (await readdir(plansDir)).filter((entry) => /^\d{4}-/.test(entry)).sort()
  } catch {
    return []
  }
}

/** The next free four-digit plan number for a repository. */
export function nextPlanNumber(plans: string[]): string {
  const numbers = plans.map((name) => Number.parseInt(name.slice(0, 4), 10)).filter((n) => Number.isFinite(n))
  const next = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
  return String(next).padStart(4, "0")
}

/**
 * Author a plan in a standalone child session: the whole authoring protocol
 * rides in the prompt (no agent file), edit scope is enforced by
 * session-scoped permission rules, and critics run as read-only explore
 * subagents the child spawns per the protocol. Returns the author's report.
 */
export async function runPlanAuthor(deps: AuthorDeps): Promise<string> {
  const { api, permission, root, invokingSessionID, objective, note } = deps
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan authors plans that /makina-implement lands inside git; run it inside a git repository`,
    )
  }
  const plans = await existingPlans(root)
  const number = nextPlanNumber(plans)

  const sessionID = await spawnSession(api, {
    parentID: invokingSessionID,
    title: `[makina] author plan ${number} — ${objective.slice(0, 40)}`,
    directory: root,
    agent: "build",
    permissions: AUTHOR_RULES,
    model: deps.model,
  })
  note(
    `plan ${number}: authoring session ${sessionID} spawned — "${objective}" (four passes, an independent critic each; edits scoped to docs/plans/) — the report arrives here when the plan publishes`,
  )

  const report = await promptAndExtract(
    api,
    sessionID,
    authorPacket({ root, objective, existingPlans: plans, nextNumber: number }),
    { retries: 3, backoffMs: 500 },
  )
  return report
}