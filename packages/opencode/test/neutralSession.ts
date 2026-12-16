import type { SessionApi } from "@makina/core/sessions.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { neutralSessionMembers } from "../src/pluginSessionMembers.ts"

/**
 * The core-facing view of an OpenCode-native session fake: `create`, `get`, `context` and the
 * model grammar go through the same host-neutral mapping the OpenCode adapter applies, while every
 * other member, and every write, reaches the fake itself so its records stay inspectable. Own keys
 * report the neutral members too, so a copy of the view (a spread) keeps them.
 */
export function neutralView<T extends object>(native: T): SessionApi {
  const neutral: Record<string, unknown> = neutralSessionMembers(
    native as unknown as PluginContext["session"],
  )
  return new Proxy(native, {
    get(target, key) {
      if (typeof key === "string" && key in neutral) {
        return neutral[key]
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      // The factory fake keeps notices in an array also named activity.
      if (key === "activity") {
        return
      }
      return value
    },
    has(target, key) {
      return (typeof key === "string" && key in neutral) || Reflect.has(target, key)
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>(Reflect.ownKeys(target))
      for (const key of Object.keys(neutral)) {
        keys.add(key)
      }
      return [...keys]
    },
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === "string" && key in neutral && !Reflect.has(target, key)) {
        return { value: neutral[key], writable: true, enumerable: true, configurable: true }
      }
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  }) as unknown as SessionApi
}
