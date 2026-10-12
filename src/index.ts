import { Plugin } from "@opencode/plugin"
import { readdir, readFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { parseFactoryConfig } from "./config.ts"
import { loadPlan } from "./plan.ts"
import { runFactory } from "./factory.ts"
import { LockHeldError } from "./checkpoint.ts"
import type { SessionApi } from "./sessions.ts"

/** Resolve a plan argument (`docs/plans/0001-slug`, `0001-slug`, or `3`) to a plan directory. */
export async function resolvePlanDir(root: string, arg: string): Promise<string> {
  const direct = resolve(root, arg)
  const tryDir = async (path: string) => {
    try {
      await readdir(path)
      return path
    } catch {
      return undefined
    }
  }
  const found = (await tryDir(direct)) ?? (await tryDir(join(root, "docs", "plans", arg)))
  if (found) return found
  if (/^\d+$/.test(arg)) {
    const plansDir = join(root, "docs", "plans")
    try {
      const entries = (await readdir(plansDir)).sort()
      const match = entries.find((entry) => entry.startsWith(`${arg}-`) || entry.startsWith(arg.padStart(4, "0") + "-"))
      if (match) return join(plansDir, match)
    } catch {
      // no plans directory
    }
  }
  throw new Error(`plan directory not found: '${arg}' (looked for ${direct} and docs/plans/${arg})`)
}

interface RulesInput {
  sessionID: string
  permissions: Array<{ action: string; resource: string; effect: string }>
}

export default Plugin.define({
  id: "makina",
  async setup(ctx) {
    const log = (message: string) => console.log("[makina]", message)
    const api = ctx.session as unknown as SessionApi
    const permission = {
      rules: (input: RulesInput) => (ctx.permission as unknown as { rules: (i: RulesInput) => Promise<unknown> }).rules(input),
    }
    const sessionDirectory = async (sessionID: string): Promise<string> => {
      const info = (await api.get({ sessionID })) as {
        location?: { directory?: string } | string
        directory?: { directory?: string }
      }
      const location = info.location
      if (typeof location === "string") return location
      if (location?.directory) return location.directory
      if (info.directory?.directory) return info.directory.directory
      throw new Error("cannot determine the session's repository directory")
    }
    const reply = async (sessionID: string, text: string, delivery: "steer" | "queue") => {
      await api.prompt({ sessionID, text, delivery })
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "implement-plan",
        description: "Execute a Makina-style plan directory end to end (factory: develop → gate → review → land per task, then integration review and plan landing)",
        execute: async ({ sessionID, prompt, delivery }) => {
          const mode = delivery ?? "steer"
          let raw = (prompt.text ?? "").trim()
          raw = raw.replace(/^\/?implement-plan\s+/i, "").trim()
          if (raw === "") {
            await reply(sessionID, "Usage: /implement-plan <plan-dir> — e.g. /implement-plan docs/plans/0001-add-math-module, or /implement-plan 1", mode)
            return
          }
          try {
            const root = await sessionDirectory(sessionID)
            const planDir = await resolvePlanDir(root, raw)
            const configText = await readFile(join(root, ".makina", "factory.toml"), "utf8").catch(() => "")
            const config = parseFactoryConfig(configText)
            const plan = await loadPlan(planDir)
            plan.relPath = relative(root, planDir)
            log(`run: plan ${plan.relPath} in ${root} (base ${config.baseBranch}, concurrency ${config.concurrency}, ${config.gates.length} gate(s))`)
            const note = (text: string) => {
              if (api.synthetic) void api.synthetic({ sessionID, text }).catch(() => {})
              log(text)
            }
            const report = await runFactory({ api, permission, root, plan, config, invokingSessionID: sessionID, log, note })
            log(`done: ${report.split("\n")[0]}`)
            await reply(sessionID, `Makina factory report for ${plan.relPath}:\n\n${report}`, mode)
          } catch (error) {
            if (error instanceof LockHeldError) {
              await reply(sessionID, `Makina factory refused to start: ${error.message}`, mode)
              return
            }
            log(`error: ${String(error)}`)
            await reply(sessionID, `Makina factory failed: ${String((error as Error)?.message ?? error)}`, mode)
          }
        },
      })
    })
    log("loaded: /implement-plan registered")
  },
})