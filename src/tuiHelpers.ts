/** Pure helpers for the TUI model picker — no TUI imports, fully testable. */

export interface VariantLike {
  id: string
}

export interface ModelInfoLike {
  providerID: string
  modelID: string
  name?: string
  variants?: readonly (string | VariantLike)[]
  cost?: ReadonlyArray<{ input?: number; output?: number }>
}

export interface SelectOptionLike<Value> {
  title: string
  value: Value
  description?: string
  category?: string
}

/** Variant ids from either shape — plain strings or `{ id }` objects. */
export function variantIds(model: ModelInfoLike): string[] {
  return (model.variants ?? []).map((variant) => (typeof variant === "string" ? variant : variant.id))
}

/** `provider/model`, with `#variant` appended when one is chosen. */
export function formatModelId(providerID: string, modelID: string, variant?: string): string {
  const base = `${providerID}/${modelID}`
  return variant ? `${base}#${variant}` : base
}

/** One select option per model: id as the title, variants and pricing in the description. */
export function modelOption(model: ModelInfoLike): SelectOptionLike<ModelInfoLike> {
  const parts: string[] = []
  if (model.name) parts.push(model.name)
  const variants = variantIds(model)
  if (variants.length > 0) parts.push(`variants: ${variants.join(", ")}`)
  const cost = model.cost?.[0]
  if (cost && typeof cost.input === "number" && typeof cost.output === "number") {
    parts.push(`$${cost.input}/$${cost.output} per M in/out`)
  }
  return {
    title: formatModelId(model.providerID, model.modelID),
    value: model,
    description: parts.join(" · ") || undefined,
    category: model.providerID,
  }
}

/** Default search: substring match over the title and description. */
export function optionSearch<Value>(query: string, options: readonly SelectOptionLike<Value>[]): SelectOptionLike<Value>[] {
  const needle = query.trim().toLowerCase()
  if (needle === "") return [...options]
  return options.filter((option) => `${option.title} ${option.description ?? ""}`.toLowerCase().includes(needle))
}

/** The role descriptions the picker shows. */
export const ROLE_DESCRIPTIONS: Record<string, string> = {
  developer: "Packet implementers + conflict resolution",
  reviewer: "Packet reviews + the reviewer edit pass",
  architect: "Integration review + integration fix pass",
}