/** The generic checks the fields of an intake record are validated with. */

function boundedText(limit: number): (value: unknown) => boolean {
  return (value) => typeof value === "string" && value !== "" && value.length <= limit
}

function oneOf(values: readonly string[]): (value: unknown) => boolean {
  return (value) => typeof value === "string" && values.includes(value)
}

/** A list of at most `limit` entries that each satisfy `entry`; an empty list is a sound one. */
function boundedList(
  limit: number,
  entry: (value: unknown) => boolean,
): (value: unknown) => boolean {
  return (value) => Array.isArray(value) && value.length <= limit && value.every(entry)
}

export { boundedList, boundedText, oneOf }
