import { expect, test } from "bun:test"
import { bridgeToolNamesOf } from "../src/claude/roleRules.ts"
import { implementingArchitectRules } from "../src/factoryRoles.ts"
import { repairPermissions } from "../src/repairRoles.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"

test("no architect is offered the task tool, which a stage-driving host never installs", () => {
  const roles = [
    implementingArchitectRules(),
    readOnlyArchitectRules(),
    repairPermissions("architect"),
    repairPermissions("reviewer"),
  ]
  for (const rules of roles) {
    expect(bridgeToolNamesOf(rules)).not.toContain("task")
  }
})
