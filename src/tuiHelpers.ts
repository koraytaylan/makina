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
  footer?: string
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

/** `provider/model` from an id that may carry a `#variant`. */
export function stripVariant(id: string): string {
  return id.split("#", 2)[0]
}

function pricingText(model: ModelInfoLike): string | undefined {
  const cost = model.cost?.[0]
  if (cost && typeof cost.input === "number" && typeof cost.output === "number") {
    return `$${cost.input} in / $${cost.output} out per M`
  }
  return undefined
}

/**
 * One select option per model, styled like OpenCode's native model picker:
 * the display name as the title, the `provider/model` id and variants as the
 * description, pricing in the footer, the provider's display name as the
 * category, and the bare id as the value.
 */
export function modelOption(model: ModelInfoLike, providerName?: string): SelectOptionLike<string> {
  const id = formatModelId(model.providerID, model.modelID)
  const parts: string[] = [id]
  const variants = variantIds(model)
  if (variants.length > 0) parts.push(`variants: ${variants.join(", ")}`)
  return {
    title: model.name ?? model.modelID,
    value: id,
    description: parts.join(" · "),
    footer: pricingText(model),
    category: providerName ?? model.providerID,
  }
}

/**
 * Fuzzy search over title, description, and category, ordered like the native
 * picker: substring matches first (title beats description beats category),
 * then subsequence matches in their original order.
 */
export function optionSearch<Value>(query: string, options: readonly SelectOptionLike<Value>[]): SelectOptionLike<Value>[] {
  const needle = query.trim().toLowerCase()
  if (needle === "") return [...options]
  const scored: Array<{ option: SelectOptionLike<Value>; score: number }> = []
  for (const option of options) {
    const title = option.title.toLowerCase()
    const description = (option.description ?? "").toLowerCase()
    const category = (option.category ?? "").toLowerCase()
    let score = 0
    if (title.includes(needle)) score = 4
    else if (description.includes(needle)) score = 3
    else if (category.includes(needle)) score = 2
    else if (
      isSubsequence(needle, `${title} ${description} ${category}`)
    ) score = 1
    if (score > 0) scored.push({ option, score })
  }
  return scored
    .toSorted((left, right) => right.score - left.score)
    .map((entry) => entry.option)
}

function isSubsequence(needle: string, haystack: string): boolean {
  let index = 0
  for (const char of haystack) {
    if (char === needle[index]) index++
    if (index === needle.length) return true
  }
  return index === needle.length
}

/** The role descriptions the picker shows. */
export const ROLE_DESCRIPTIONS: Record<string, string> = {
  developer: "Packet implementers + conflict resolution",
  reviewer: "Packet reviews + the reviewer edit pass",
  architect: "Integration review + integration fix pass",
}