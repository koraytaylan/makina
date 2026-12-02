import { expect, test } from "bun:test"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { repairPermissions } from "@makina/core/repairRoles.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { bridgeToolNamesOf } from "../src/roleRules.ts"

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
