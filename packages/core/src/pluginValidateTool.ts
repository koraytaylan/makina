/** The `validate_plan` tool: structural plan validation and the static refusals approval applies. */

import { isAbsolute, resolve } from "node:path"
import { loadFactoryConfig } from "./config.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { repositoryRoot, tryRepositoryRoot } from "./gitRepository.ts"
import { MAKINA_PERMISSIONS, toolResult } from "./permissions.ts"
import { validatePlan } from "./plan.ts"
import { authoredPlanIssues } from "./planningValidation.ts"
import { relativeInside } from "./planPaths.ts"
import { canonicalDirectory, type MakinaTool, type ToolExecution } from "./pluginContract.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { type SessionApi, sessionLocation } from "./sessions.ts"
import type { Plan } from "./types.ts"

function validatePlanToolDefinition(api: SessionApi): MakinaTool {
  return {
    name: "validate_plan",
    permission: MAKINA_PERMISSIONS.validatePlan,
    description:
      "Validate plan structure (layout, parsed frontmatter, DAGs, architecture, invariants and grain), including older records needing repair, and report under readiness every static refusal approval applies whatever the plan's progress (declared plan and task checks, the ARCHITECTURE.md Feasibility rows and preflight_checks, execution-witness baseline sources, execution route, operations, check names, verification authority and toolchains on the login PATH). This does not execute proofs or certify execution readiness or publication: planning/approval and repair independently validate permissions, saved progress and executable feasibility evidence.",
    input: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: "Plan directory, absolute or relative to root",
        },
        root: {
          type: "string",
          description:
            "Absolute directory inside this session's checkout used to resolve a relative path; defaults to the checkout root",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: (input, execution) => validatePlanTool(api, input, execution),
  }
}

/** Resolve a draft path and encode validation issues, including filesystem errors, as tool content. */
async function validatePlanTool(
  api: SessionApi,
  rawInput: unknown,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as { path?: unknown; root?: unknown }
  if (typeof input.path !== "string" || input.path.trim() === "") {
    return toolResult({ ok: false, issues: ["path is required"] })
  }
  if (input.root !== undefined && (typeof input.root !== "string" || !isAbsolute(input.root))) {
    return toolResult({ ok: false, issues: ["root must be an absolute repository path"] })
  }
  try {
    await roleMilestone(api, execution.sessionID, "Validating the plan.", { stage: "validate" })
    const path = await validationPath(api, { path: input.path, root: input.root }, execution)
    const { plan, issues } = await validatePlan(path)
    if (!plan) {
      return toolResult({ ok: false, issues })
    }
    return toolResult({
      ok: true,
      slug: plan.slug,
      tasks: plan.tasks.length,
      readiness: await staticExecutionReadiness(plan),
    })
  } catch (error) {
    return toolResult({ ok: false, issues: [errorMessage(error)] })
  }
}

/**
 * Resolve the plan directory to validate against the invoking session's checkout
 * root, never the server's working directory or a model-supplied root. Both the
 * plan path and an explicit `root` must canonicalize to the checkout or inside it;
 * anything else is refused before any plan file is read.
 * @throws {Error} When the session location is unknown or the path lies outside the checkout.
 */
async function validationPath(
  api: SessionApi,
  input: { path: string; root?: string },
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<string> {
  const location = await sessionLocation(api, execution.sessionID, execution.signal)
  const checkout = (await tryRepositoryRoot(location)) ?? location
  let base: string
  if (input.root === undefined) {
    base = checkout
  } else {
    base = await insideCheckout(checkout, input.root)
  }
  let path: string
  if (isAbsolute(input.path)) {
    ;({ path } = input)
  } else {
    path = resolve(base, input.path)
  }
  return insideCheckout(checkout, path)
}

/**
 * The canonical form of `path` when it is the checkout or lies strictly inside it.
 * @throws {Error} When the path lies outside the checkout, with a refusal.
 */
async function insideCheckout(checkout: string, path: string): Promise<string> {
  const canonicalCheckout = await canonicalDirectory(checkout)
  const canonical = await canonicalDirectory(path)
  if (
    canonical === canonicalCheckout ||
    relativeInside(canonicalCheckout, canonical) !== undefined
  ) {
    return canonical
  }
  throw new Error(asRefusal("plan path must be inside this session's checkout"))
}

/**
 * Cheap pre-pass check, exactly the static refusals approval applies to an authored plan
 * ({@link authoredPlanIssues}), without the new-plan state checks, so an approved or running plan
 * is judged too. Plan-owned witness files may still be uncommitted in the working tree.
 */
async function staticExecutionReadiness(
  plan: Plan,
): Promise<{ ok: boolean; issues: string[]; scope: "approval" }> {
  try {
    const checkout = await repositoryRoot(plan.dir)
    const config = await loadFactoryConfig(checkout)
    const issues = await authoredPlanIssues(plan, config, checkout, { allowPlanWorkingTree: true })
    return { ok: issues.length === 0, issues, scope: "approval" }
  } catch (error) {
    return {
      ok: false,
      issues: [`approval check unavailable: ${errorMessage(error)}`],
      scope: "approval",
    }
  }
}

export { validatePlanToolDefinition }
