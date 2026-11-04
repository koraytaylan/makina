/** Title prefixes of the repair roles the coordinator drives; the host appends the model. */
export const REPAIR_ROLE_TITLES = [
  ["Architect: Makina repair", "architect"],
  ["Architect review: Makina repair", "reviewer"],
] as const

/** Model-facing frame that opens every informational activity milestone. */
export const ACTIVITY_FRAME_PREFIX = "[makina activity"
