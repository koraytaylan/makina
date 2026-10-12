import { Plugin } from "@opencode/plugin"
import { readdir, readFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { parseFactoryConfig } from "./config.ts"
import { loadPlan, validatePlan } from "./plan.ts"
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

export default Plugin.define({
  id: "makina",
  async setup(ctx) {
    const log = (message: string) => console.log("[makina]", message)
    const api = ctx.session as unknown as SessionApi
    const rawSession = ctx.session as unknown as {
      switchAgent(input: { sessionID: string; agent: string }): Promise<void>
    }
    const permission = {
      rules: (input: { sessionID: string; permissions: Array<{ action: string; resource: string; effect: string }> }) =>
        (ctx.permission as unknown as { rules: (i: typeof input) => Promise<unknown> }).rules(input),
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

    // ---- Host validation tool: the plan author iterates against this -----
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "makina", description: "Makina plan factory tooling" })
      editor.add({
        name: "validate_plan",
        description:
          "Validate a drafted Makina-style plan directory against the authoring contract (layout, frontmatter, DAG, architecture declarations, invariant closure, grain). Returns every independent issue at once; ok=true means the plan would publish.",
        input: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Plan directory, e.g. docs/plans/0001-add-thing — absolute, or relative to root",
            },
            root: {
              type: "string",
              description: "Repository root used to resolve a relative path; omit when path is absolute",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
        options: { namespace: "makina" },
        execute: async (rawInput: unknown) => {
          const input = (rawInput ?? {}) as { path?: unknown; root?: unknown }
          if (typeof input.path !== "string") {
            return { content: JSON.stringify({ ok: false, issues: ["path is required"] }) }
          }
          const path = resolve(typeof input.root === "string" ? input.root : process.cwd(), input.path)
          try {
            const { plan, issues } = await validatePlan(path)
            return {
              content: JSON.stringify(
                plan ? { ok: true, slug: plan.slug, tasks: plan.tasks.length } : { ok: false, issues },
              ),
            }
          } catch (error) {
            return { content: JSON.stringify({ ok: false, issues: [String((error as Error)?.message ?? error)] }) }
          }
        },
      })
    })

    await ctx.command.transform((editor) => {
      // ---- /makina-implement: run the factory on a plan -------------------
      const implement = async ({ sessionID, prompt, delivery }: { sessionID: string; prompt: { text?: string }; delivery?: "steer" | "queue" }) => {
        const mode = delivery ?? "steer"
        let raw = (prompt.text ?? "").trim()
        raw = raw.replace(/^\/?(?:makina-implement|implement-plan)\s+/i, "").trim()
        if (raw === "") {
          await reply(sessionID, "Usage: /makina-implement <plan-dir> — e.g. /makina-implement docs/plans/0001-add-math-module, or /makina-implement 1", mode)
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
      }

      editor.add({
        name: "makina-implement",
        description: "Execute a Makina-style plan directory end to end (factory: develop → gate → review → land per task, then integration review and plan landing)",
        execute: implement,
      })

      editor.add({
        name: "implement-plan",
        description: "Alias of /makina-implement",
        execute: implement,
      })

      // ---- /makina-plan: author a new plan --------------------------------
      editor.add({
        name: "makina-plan",
        description: "Author a new Makina-style plan for an objective — four passes (outline, architecture, packets, closure), an independent critic per pass, host validation, published under docs/plans/",
        execute: async ({ sessionID, prompt, delivery }: { sessionID: string; prompt: { text?: string }; delivery?: "steer" | "queue" }) => {
          const mode = delivery ?? "steer"
          const objective = (prompt.text ?? "").trim().replace(/^\/?makina-plan\s+/i, "").trim()
          if (objective === "") {
            await reply(sessionID, "Usage: /makina-plan <objective> — e.g. /makina-plan add a retry budget to the HTTP client", mode)
            return
          }
          try {
            await rawSession.switchAgent({ sessionID, agent: "makina-plan" })
            await reply(
              sessionID,
              `Author a new plan for this objective, following the makina-plan protocol from your system instructions exactly:\n\n${objective}`,
              mode,
            )
          } catch (error) {
            log(`plan command failed: ${String(error)}`)
            await reply(sessionID, `Makina plan authoring failed to start: ${String((error as Error)?.message ?? error)} — is the makina-plan agent installed?`, mode)
          }
        },
      })
    })
    log("loaded: /makina-plan, /makina-implement (alias /implement-plan), makina_validate_plan registered")
  },
})