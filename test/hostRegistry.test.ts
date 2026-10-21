import { afterEach, describe, expect, test } from "bun:test"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"

const NAME = "host-registry-test"
const KEY = Symbol.for(`opencode-makina.${NAME}`)
const host = globalThis as typeof globalThis & Record<symbol, unknown>

afterEach(() => {
  delete host[KEY]
})

describe("reloadSafeRegistry", () => {
  test("creates once under the namespaced registered symbol and reuses the value", () => {
    let created = 0
    const create = () => {
      created += 1
      return new Map<string, number>()
    }
    const first = reloadSafeRegistry(NAME, create)
    const second = reloadSafeRegistry(NAME, create)
    expect(second).toBe(first)
    expect(created).toBe(1)
    expect(host[KEY]).toBe(first)
  })

  test("adopts a value stored by another module instance", () => {
    const existing = new Set(["resumed"])
    host[KEY] = existing
    expect(reloadSafeRegistry(NAME, () => new Set<string>())).toBe(existing)
  })

  test("keeps distinct names isolated", () => {
    const other = `${NAME}-other`
    try {
      expect(reloadSafeRegistry(NAME, () => ({ id: 1 }))).not.toBe(
        reloadSafeRegistry(other, () => ({ id: 2 })),
      )
    } finally {
      delete host[Symbol.for(`opencode-makina.${other}`)]
    }
  })
})
