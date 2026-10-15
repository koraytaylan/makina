const JSON_FENCE = /^```(?:json)?[^\S\n]*\r?\n([\s\S]*?)^```[^\S\n]*$/gmu
const OBJECT_DELIMITER = /[{}]/u

/** Read one object, allowing prose around one fenced payload but never choosing between decisions. */
export function structuredReply(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  const fences = [...trimmed.matchAll(JSON_FENCE)]
  if (fences.length > 1) return null
  const fence = fences[0]
  if (
    fence &&
    OBJECT_DELIMITER.test(
      trimmed.slice(0, fence.index) + trimmed.slice(fence.index + fence[0].length),
    )
  )
    return null
  try {
    const raw: unknown = JSON.parse(fences[0]?.[1] ?? trimmed)
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
