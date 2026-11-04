/**
 * Host-neutral model picker data: the value a picker uses for "inherit", the label every picker
 * names a role by, and the case-insensitive search over the options a picker offers.
 */

import type { ModelRole } from "./configModels.ts"

/** The picker value that restores a role to the invoking chat's model. */
export const INHERIT_MODEL = "inherit"

/** Display name of each role in pickers and their titles. */
export const ROLE_LABELS: Record<ModelRole, string> = {
  architect: "Architect",
  developer: "Developer",
  orchestrator: "Orchestrator",
  reviewer: "Reviewer",
}

/** The options whose title, description or category contains the query, ignoring case. */
export function searchModelOptions<
  T extends { readonly title: string; readonly description?: string; readonly category?: string },
>(query: string, options: readonly T[]): readonly T[] {
  const search = query.trim().toLowerCase()
  return options.filter((option) =>
    `${option.title} ${option.description ?? ""} ${option.category ?? ""}`
      .toLowerCase()
      .includes(search),
  )
}
