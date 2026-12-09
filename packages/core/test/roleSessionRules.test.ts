import { expect, test } from "bun:test"
import { developerRules, implementingArchitectRules, reviewerRules } from "../src/factoryRoles.ts"
import { planningPermissions } from "../src/planningFiles.ts"
import { repairPermissions } from "../src/repairRoles.ts"
import type { PermissionRule, Plan, Task } from "../src/types.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION, readOnlyArchitectRules } from "../src/verification.ts"

const PLAN = { relPath: "docs/plans/0001-rules" } as Plan
const TASK = { touches: ["src/a.ts"] } as Task

/** The rules of every role a run, a repair or a planning starts, by the role's name. */
const ROLE_RULES: ReadonlyArray<readonly [string, PermissionRule[]]> = [
  ["developer", developerRules(PLAN)],
  ["task developer", developerRules(PLAN, TASK)],
  ["reviewer", reviewerRules(PLAN)],
  ["implementing architect", implementingArchitectRules()],
  ["read-only architect", readOnlyArchitectRules()],
  ["repair architect", repairPermissions("architect")],
  ["repair reviewer", repairPermissions("reviewer")],
  ["plan owner", planningPermissions("/repo", ["docs/plans/0001-rules/PLAN.md"], true)],
  ["plan author", planningPermissions("/repo", ["docs/plans/0001-rules/PLAN.md"], false)],
]

/** The effect of the last rule that covers `action` for every resource, which decides whether a session is offered the tool. */
function offered(rules: readonly PermissionRule[], action: string): string | undefined {
  return rules.findLast(
    (rule) => (rule.action === "*" || rule.action === action) && rule.resource === "*",
  )?.effect
}

test("no role's rules allow an action that reaches past its own session", () => {
  const allowed = ROLE_RULES.flatMap(([role, rules]) =>
    ACTIONS_PAST_THE_ROLE_SESSION.filter((action) => offered(rules, action) !== "deny").map(
      (action) => `${role}: ${action}`,
    ),
  )
  expect(allowed).toEqual([])
})

/** Host tools no role is offered, each by the id OpenCode registers it under and what it does past a role's session. */
const TOOLS_PAST_THE_SESSION: readonly [string, string][] = [
  [
    "experimental_image_generate",
    "the image tool, which writes and reads files of its own choosing in a background job",
  ],
  ["tui_open_terminal", "the terminal UI's tool that opens a terminal in the person's interface"],
  ["tui_write_terminal", "the terminal UI's tool that types into the person's terminal"],
]

test.each(TOOLS_PAST_THE_SESSION)("no role's rules offer it %s: %s", (action) => {
  const offeredTo = ROLE_RULES.filter(([, rules]) => offered(rules, action) !== "deny").map(
    ([role]) => role,
  )
  expect(offeredTo).toEqual([])
})
