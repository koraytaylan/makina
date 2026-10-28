/**
 * Permission names of the plugin's own tools: the registered tool permissions
 * and every role allow/deny rule refer to these, so a rule can never name a
 * permission that no tool is registered under.
 */
export const MAKINA_PERMISSIONS = {
  plan: "makina_plan",
  repair: "makina_repair",
  repairFeedback: "makina_repair_feedback",
  config: "makina_config",
  implement: "makina_implement",
  task: "makina_task",
  verify: "makina_verify",
} as const

/** The tool namespace shared by every Makina tool registration, so each registrar declares it identically. */
export const MAKINA_TOOL_NAMESPACE = {
  name: "makina",
  description: "Makina plan factory tooling",
} as const

/** Frame a Makina tool's result value as the JSON text every host returns to the model. */
export function toolResult(value: unknown): { content: string } {
  return { content: JSON.stringify(value) }
}
