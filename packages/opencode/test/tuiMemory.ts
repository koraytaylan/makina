/** The host's in-memory storage as the TUI views read it: a value kept for the life of one fixture, mutated in place. */

/** A `storage.memory` over a map a test can read: each key keeps the one value its first reader gave. */
export function memoryStorage() {
  const remembered = new Map<string, object>()
  return {
    remembered,
    memory: (key: string, options: { initial: object }) => {
      const value = remembered.get(key) ?? options.initial
      remembered.set(key, value)
      return [value, (mutation: (draft: object) => void) => mutation(value)]
    },
  }
}
