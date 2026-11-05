/** Repair role permissions: the rules each repair role is spawned with and the repair worker contract. */
import { afterEach, expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { repairPacket } from "../src/promptsRepair.ts"
import { repairPermissions } from "../src/repairRoles.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
import {
  ARCHITECT_DENIED,
  closeRepairFixtures,
  fixture,
  REVIEW_DENIED,
} from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

test("repair architects are denied nested lifecycle runs and review architects every side effect up front", () => {
  const decision = (rules: ReturnType<typeof repairPermissions>, action: string) =>
    rules.findLast(
      (rule) => new Bun.Glob(rule.action).match(action) && new Bun.Glob(rule.resource).match("x"),
    )?.effect
  const reviewer = repairPermissions("reviewer")
  const architect = repairPermissions("architect")
  for (const action of REVIEW_DENIED) {
    expect(decision(reviewer, action)).toBe("deny")
    expect(decision(architect, action)).toBe(
      (ARCHITECT_DENIED.includes(action) && "deny") || "allow",
    )
  }
  for (const action of ["edit", "makina_repair", "shell", "makina_verify"]) {
    expect(decision(architect, action)).toBe("allow")
  }
  for (const action of ["read", "grep", "shell", "makina_verify"]) {
    expect(decision(reviewer, action)).toBe("allow")
  }
})

test("repair review architects share the factory's single read-only architect rule set", () => {
  expect(repairPermissions("reviewer")).toEqual(readOnlyArchitectRules())
})

test.each(["architect", "reviewer"] as const)(
  "%s has no binding tool-permission rule",
  async (role) => {
    const h = await fixture()
    const rules = repairPermissions(role)
    const decision = (candidate: string) =>
      rules.findLast(
        (rule) =>
          new Bun.Glob(rule.action).match("shell") && new Bun.Glob(rule.resource).match(candidate),
      )?.effect
    const head = (await gitOk(h.root, ["rev-parse", "HEAD"])).trim()
    const command = `git merge-base --is-ancestor ${head} HEAD`
    expect(decision(command)).toBe("allow")
    expect(await gitOk(h.root, ["merge-base", "--is-ancestor", head, "HEAD"])).toBe("")
    for (const permitted of [
      "git branch --show-current",
      "git worktree list",
      "git merge",
      "git merge topic",
      "git merge-file a b c",
      "git merge-index helper",
      "git checkout-index -a",
      "git reset --hard",
      "git switch topic",
    ]) {
      expect(decision(permitted)).toBe("allow")
    }
  },
)

test("the repair contract retains evidence, completion, lifecycle, and user-work boundaries", () => {
  const packet = repairPacket({
    root: "/repo",
    instructions: "check 18 against 17",
    toolCalling: "code-mode",
  })
  for (const rule of [
    "PLAN.md (or legacy SCOPE.md)",
    "missing or malformed records as findings",
    "git merge-base --is-ancestor",
    "account for squash landing",
    "run the packet's relevant Done when proofs",
    "BOTH its own STATUS.md marker",
    "frontmatter takes precedence",
    "integration/acceptance evidence",
    "never change version numbers",
    "do not call makina_implement",
    "use makina_repair with the named plan",
    "leaving unfinished tasks pending",
    "manually write .makina/factory state or locks",
    "overlapping changes require user guidance",
    "never git add -A",
    "use makina_validate_plan",
    "Verify the original refusal condition without starting implementation",
    "explicitly report it as still blocked",
    "never claim success from inspection",
  ]) {
    expect(packet).toContain(rule)
  }
})

test("the orchestrator may only delegate through makina_task; every other side effect is denied", () => {
  const rules = repairPermissions("orchestrator")
  const decision = (action: string) =>
    rules.findLast((rule) => new Bun.Glob(rule.action).match(action))?.effect
  expect(decision("makina_task")).toBe("allow")
  for (const action of [
    "shell",
    "edit",
    "subagent",
    "makina_implement",
    "makina_repair",
    "makina_repair_feedback",
    "makina_config",
    "makina_plan",
    "makina_validate_plan",
    "makina_verify",
    "webfetch",
    "websearch",
    "an_unlisted_future_tool",
    // Nothing outside the coordinator's checkout is reached.
    "external_directory",
  ]) {
    expect(decision(action)).toBe("deny")
  }
  for (const action of ["read", "grep", "glob", "execute"]) {
    expect(decision(action)).toBe("allow")
  }
  expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  expect(rules.filter((rule) => rule.action === "makina_task")).toEqual([
    { action: "makina_task", resource: "*", effect: "allow" },
  ])
})
