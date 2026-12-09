/**
 * The toolchains a repair's roles keep in their shells: every program its target plans declare. A repair runs the
 * targets' own checks and witnesses, so their declared toolchains are what its shell needs; a role that finds a
 * program missing reports a plan blocker that adds it, as a run's roles do.
 */

import { join } from "node:path"
import { readFrontmatter } from "./planFrontmatter.ts"
import { PLAN_SCOPE_DOCUMENT, planDirPath } from "./planPaths.ts"
import { readRecordText } from "./status.ts"
import { parseToolchains } from "./toolchains.ts"

/**
 * The toolchains one target plan declares in `checkout`, or undefined when its PLAN.md declares none or cannot be
 * read. The document is read as a plan record: a symbolic link is not followed, so a file outside the plan never
 * names a toolchain.
 */
async function targetToolchains(checkout: string, slug: string): Promise<string[] | undefined> {
  const text = await readRecordText(join(planDirPath(checkout, slug), PLAN_SCOPE_DOCUMENT))
  if (typeof text !== "string") {
    return undefined
  }
  const { toolchains, issues } = parseToolchains(readFrontmatter(text)?.meta.toolchains)
  if (issues.length > 0) {
    return undefined
  }
  return toolchains
}

/**
 * The union of the toolchains every target plan in `checkout` declares, in first-declared order. Undefined when there
 * is no target, or any target declares none or cannot be read: such a repair keeps every home toolchain, as a run of
 * a plan approved before toolchains were declared does, rather than lose a program a target's checks need.
 */
async function repairToolchains(
  checkout: string,
  targets: readonly string[],
): Promise<string[] | undefined> {
  if (targets.length === 0) {
    return undefined
  }
  const declared = await Promise.all(targets.map((slug) => targetToolchains(checkout, slug)))
  if (declared.some((names) => names === undefined)) {
    return undefined
  }
  return [...new Set(declared.flatMap((names) => names ?? []))]
}

export { repairToolchains }
