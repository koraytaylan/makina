import { Plugin } from "@opencode/plugin"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { isGitRepo } from "./git.ts"
import { parseFactoryConfig } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { loadPlan, validatePlan } from "./plan.ts"
import { runFactory } from "./factory.ts"
import { runPlanAuthor } from "./author.ts"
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

      // ---- makina_config: read and change the factory settings -----------
      editor.add({
        name: "config",
        description:
          "Read or change this repository's makina factory settings (.makina/factory.toml). action=get returns the parsed config (or its validation error); action=set applies only the provided values — base_branch, land_strategy, concurrency, and the per-role models developer/reviewer/architect (provider/model ids, an empty string unsets a role) — validates the result fail-closed, and writes the file only when it parses.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["get", "set"], description: "read the settings, or change them" },
            root: { type: "string", description: "Repository root (absolute path)" },
            values: {
              type: "object",
              properties: {
                base_branch: { type: "string" },
                land_strategy: { type: "string", enum: ["squash", "merge"] },
                concurrency: { type: "integer", minimum: 1 },
                developer: { type: "string", description: "provider/model id for the developer role; empty string unsets" },
                reviewer: { type: "string", description: "provider/model id for the reviewer role; empty string unsets" },
                architect: { type: "string", description: "provider/model id for the architect role; empty string unsets" },
              },
              additionalProperties: false,
            },
          },
          required: ["action", "root"],
          additionalProperties: false,
        },
        options: { namespace: "makina" },
        execute: async (rawInput: unknown) => {
          const input = (rawInput ?? {}) as {
            action?: unknown
            root?: unknown
            values?: Record<string, unknown>
          }
          if (input.action !== "get" && input.action !== "set") {
            return { content: JSON.stringify({ ok: false, error: "action must be 'get' or 'set'" }) }
          }
          if (typeof input.root !== "string") {
            return { content: JSON.stringify({ ok: false, error: "root (repository root) is required" }) }
          }
          const configPath = join(input.root, ".makina", "factory.toml")
          const text = await readFile(configPath, "utf8").catch(() => "")
          if (input.action === "get") {
            try {
              return { content: JSON.stringify({ ok: true, exists: text !== "", config: parseFactoryConfig(text) }) }
            } catch (error) {
              return { content: JSON.stringify({ ok: false, exists: text !== "", error: (error as Error).message }) }
            }
          }
          if (!(await isGitRepo(input.root))) {
            return {
              content: JSON.stringify({
                ok: false,
                error: `refused: ${input.root} is not a git repository — the makina factory works inside git repositories only`,
              }),
            }
          }
          const values: Record<string, unknown> = input.values ?? {}
          const allowed = new Set(["base_branch", "land_strategy", "concurrency", "developer", "reviewer", "architect"])
          for (const key of Object.keys(values)) {
            if (!allowed.has(key)) {
              return { content: JSON.stringify({ ok: false, error: `unknown setting '${key}'` }) }
            }
          }
          try {
            const edited = editedConfig(text, values as never)
            await mkdir(join(input.root, ".makina"), { recursive: true })
            await writeFile(configPath, edited.text.endsWith("\n") ? edited.text : edited.text + "\n")
            log(`config updated in ${input.root}`)
            return { content: JSON.stringify({ ok: true, config: edited.config }) }
          } catch (error) {
            return { content: JSON.stringify({ ok: false, error: (error as Error).message }) }
          }
        },
      })
    })

    await ctx.command.transform((editor) => {
      // ---- /makina-implement: run the factory on a plan -------------------
      const implement = async ({ sessionID, prompt, delivery }: { sessionID: string; prompt: { text?: string }; delivery?: "steer" | "queue" }) => {
        const mode = delivery ?? "steer"
        let raw = (prompt.text ?? "").trim()
        raw = raw.replace(/^\/?makina-implement\s+/i, "").trim()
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

      // ---- /makina-plan: author a new plan (standalone child session) -----
      editor.add({
        name: "makina-plan",
        description: "Author a new Makina-style plan for an objective — four passes (outline, architecture, packets, closure), an independent read-only critic per pass, host validation, published under docs/plans/",
        execute: async ({ sessionID, prompt, delivery }: { sessionID: string; prompt: { text?: string }; delivery?: "steer" | "queue" }) => {
          const mode = delivery ?? "steer"
          const objective = (prompt.text ?? "").trim().replace(/^\/?makina-plan\s+/i, "").trim()
          if (objective === "") {
            await reply(sessionID, "Usage: /makina-plan <objective> — e.g. /makina-plan add a retry budget to the HTTP client", mode)
            return
          }
          try {
            const root = await sessionDirectory(sessionID)
            const configText = await readFile(join(root, ".makina", "factory.toml"), "utf8").catch(() => "")
            const config = parseFactoryConfig(configText)
            const report = await runPlanAuthor({ api, permission, root, invokingSessionID: sessionID, objective, model: config.models.author, log })
            log(`plan authoring finished: ${report.split("\n")[0]}`)
            await reply(sessionID, `Makina plan authoring report:\n\n${report}`, mode)
          } catch (error) {
            log(`plan command failed: ${String(error)}`)
            await reply(sessionID, `Makina plan authoring failed: ${String((error as Error)?.message ?? error)}`, mode)
          }
        },
      })
      // ---- /makina-config: interactive settings popup ----------------------
      editor.add({
        name: "makina-config",
        description: "Show and change this repo's makina factory settings (per-role models, base branch, land strategy, concurrency) in an interactive popup",
        execute: async ({ sessionID, prompt, delivery }: { sessionID: string; prompt: { text?: string }; delivery?: "steer" | "queue" }) => {
          const mode = delivery ?? "steer"
          try {
            const root = await sessionDirectory(sessionID)
            if (!(await isGitRepo(root))) {
              await reply(
                sessionID,
                `Makina config refused: ${root} is not a git repository — the factory settings live in a repository's .makina/factory.toml and the factory itself runs only inside git repositories. Start a session inside a git repository and run /makina-config there.`,
                mode,
              )
              return
            }
            const text = await readFile(join(root, ".makina", "factory.toml"), "utf8").catch(() => "")
            let settings: unknown
            let settingsError: string | undefined
            try {
              settings = parseFactoryConfig(text)
            } catch (error) {
              settings = null
              settingsError = (error as Error).message
            }
            await reply(
              sessionID,
              [
                `Show the makina factory settings for this repository and let me change them, with the question tool.`,
                ``,
                settingsError
                  ? `The current factory.toml is INVALID: ${settingsError} — offer to fix it with the makina_config tool (action set) and ask me what it should say.`
                  : `Current settings:\n${JSON.stringify(settings, null, 2)}`,
                ``,
                `Run a cascading picker:`,
                `1. ONE question call with: base branch (free-form), land strategy (squash or merge), concurrency (integer >= 1), and which role models to change — a multiple-choice question over developer, reviewer, and architect with a "none" option.`,
                `2. For each chosen role, keep cascading with further question calls built from LIVE inventory data you fetch with the opencode models tool: provider (options = the available providers), then model (options = that provider's models — many carry variants; list them in the option descriptions), then variant (only when the chosen model lists variants — offer them plus "default" to omit the variant).`,
                `3. Apply exactly my choices with the makina_config tool (action set, root: ${root}; an empty string for a role unsets it), then read the settings back (action get) and show me the result. Model ids apply as provider/model, with a chosen variant as provider/model#variant.`,
                ``,
                `If the question tool is unavailable, print the settings and ask in plain text.`,
              ].join("\n"),
              mode,
            )
          } catch (error) {
            log(`config command failed: ${String(error)}`)
            await reply(sessionID, `Makina config failed: ${String((error as Error)?.message ?? error)}`, mode)
          }
        },
      })
    })
    log("loaded: /makina-plan, /makina-implement, /makina-config, makina_validate_plan, makina_config")
  },
})