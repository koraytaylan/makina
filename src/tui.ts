/**
 * The TUI side of the makina plugin: /makina-config becomes OpenCode's own
 * searchable picker — native dialogs (`ui.dialog.select` with fuzzy search),
 * models styled like the built-in picker (name, id + variants, pricing,
 * provider categories), applied through the same fail-closed config
 * validation the factory uses. Zero model spend.
 */
import { Plugin } from "@opencode/plugin/tui"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { isGitRepo } from "./git.ts"
import { registerPlanReview } from "./tuiPlan.tsx"
import { registerPlanAuthorTab } from "./tuiAuthor.ts"
import { registerMakinaDashboard } from "./tuiDashboard.tsx"
import { formatModelId, modelOption, optionSearch, stripVariant, variantIds, ROLE_DESCRIPTIONS, type ModelInfoLike } from "./tuiHelpers.ts"

export default Plugin.define({
  id: "makina.cli",
  setup(context) {
    const unregisterReview = registerPlanReview(context)
    const unregisterPlanAuthorTab = registerPlanAuthorTab(context)
    const unregisterDashboard = registerMakinaDashboard(context)
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "makina.config",
          title: "Makina factory settings",
          group: "Makina",
          palette: true,
          slash: { name: "makina-config" },
          run: () => {
            void runConfig(context).catch((error) => {
              void context.ui.toast.show({ title: "Makina config failed", message: String((error as Error)?.message ?? error), variant: "error" })
            })
          },
        },
      ],
    }))
    return () => {
      unregisterReview()
      unregisterPlanAuthorTab()
      unregisterDashboard()
    }
  },
})

async function runConfig(context: TuiContext): Promise<void> {
  const location = context.location ?? context.data.location.default()
  const root = location.directory
  const cancel = () => {
    void context.ui.toast.show({ message: "Cancelled — nothing written", variant: "info" })
  }

  // Refuse before anything opens when this is not a git repository.
  if (!(await isGitRepo(root))) {
    void context.ui.toast.show({
      title: "Makina config refused",
      message: `${root} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: 6000,
    })
    return
  }

  const configPath = join(root, ".makina", "factory.toml")
  const text = await readFile(configPath, "utf8").catch(() => "")
  let config
  try {
    config = parseFactoryConfig(text)
  } catch (error) {
    await context.ui.dialog.alert({
      title: "factory.toml is invalid",
      message: `${(error as Error).message}\n\nFix the file and run /makina-config again.`,
    })
    return
  }

  const baseBranch = await context.ui.dialog.prompt({ title: "Base branch", placeholder: config.baseBranch })
  if (baseBranch === undefined) return cancel()

  const land = await context.ui.dialog.select({
    title: "Land strategy",
    current: config.landStrategy,
    options: [
      { title: "squash", value: "squash", description: "One commit on the base branch" },
      { title: "merge", value: "merge", description: "Keep the plan branch's commits with a merge commit" },
    ],
  })
  if (land === undefined) return cancel()

  let concurrency: number | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await context.ui.dialog.prompt({ title: "Concurrency", placeholder: String(config.concurrency) })
    if (raw === undefined) return cancel()
    if (raw.trim() === "") break
    const parsed = Number.parseInt(raw.trim(), 10)
    if (Number.isInteger(parsed) && parsed >= 1) {
      concurrency = parsed
      break
    }
    await context.ui.dialog.alert({ title: "Invalid concurrency", message: "Enter an integer >= 1, or leave empty to keep the current value." })
  }

  await context.data.location.provider.sync(location).catch(() => {})
  const providers = (context.data.location.provider.list(location) ?? []) as ReadonlyArray<{ id: string; name?: string }>
  const providerNames = new Map(providers.map((provider) => [provider.id, provider.name ?? provider.id]))

  await context.data.location.model.sync(location).catch(() => {})
  const models = (context.data.location.model.list(location) ?? []) as readonly ModelInfoLike[]
  const modelOptions = models.map((model) => modelOption(model, providerNames.get(model.providerID)))
  const modelById = new Map(modelOptions.map((option, index) => [option.value, models[index]]))

  const roles: Record<string, string> = {}
  for (;;) {
    const which = await context.ui.dialog.select({
      title: "Role models",
      current: "done",
      options: [
        ...Object.entries(ROLE_DESCRIPTIONS).map(([role, description]) => ({
          title: role,
          value: role,
          description: config.models[role as keyof typeof config.models]
            ? `${description} — current ${config.models[role as keyof typeof config.models]}`
            : `${description} — unset (inherits the invoking session's model)`,
          category: "change a role",
        })),
        { title: "done — apply settings", value: "done", description: "Write the changes to .makina/factory.toml", category: "finish" },
      ],
    })
    if (which === undefined || which === "done") break

    const currentId = config.models[which as keyof typeof config.models]
    const chosenId = await context.ui.dialog.select({
      title: `Model for the ${which} role`,
      placeholder: "Search models…",
      current: currentId === undefined ? undefined : stripVariant(currentId),
      options: modelOptions,
      search: (query, options) => optionSearch(query, options),
    })
    if (chosenId === undefined) return cancel()
    const chosen = modelById.get(chosenId)
    if (!chosen) return cancel()

    const variants = variantIds(chosen)
    if (variants.length > 0) {
      const variant = await context.ui.dialog.select({
        title: `Variant for ${chosen.name ?? chosen.modelID}`,
        options: [
          { title: "default", value: "", description: "Omit the variant — use the model's default" },
          ...variants.map((value) => ({ title: value, value })),
        ],
      })
      if (variant === undefined) return cancel()
      roles[which] = formatModelId(chosen.providerID, chosen.modelID, variant === "" ? undefined : variant)
    } else {
      roles[which] = formatModelId(chosen.providerID, chosen.modelID)
    }
    void context.ui.toast.show({ message: `${which} → ${roles[which]}`, variant: "success" })
  }

  const values: Record<string, unknown> = {}
  if (baseBranch.trim() !== "" && baseBranch.trim() !== config.baseBranch) values.base_branch = baseBranch.trim()
  if (land !== config.landStrategy) values.land_strategy = land
  if (concurrency !== undefined && concurrency !== config.concurrency) values.concurrency = concurrency
  for (const [role, id] of Object.entries(roles)) values[role] = id
  if (Object.keys(values).length === 0) {
    void context.ui.toast.show({ message: "Nothing to change — settings untouched", variant: "info" })
    return
  }

  try {
    const edited = editedConfig(text, values as never)
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(configPath, edited.text.endsWith("\n") ? edited.text : edited.text + "\n")
  } catch (error) {
    await context.ui.dialog.alert({ title: "Refused", message: (error as Error).message })
    return
  }

  const summary = [
    `base: ${editedSummary(config.baseBranch, values.base_branch as string | undefined)}`,
    `land: ${editedSummary(config.landStrategy, values.land_strategy as string | undefined)}`,
    `concurrency: ${editedSummary(String(config.concurrency), values.concurrency === undefined ? undefined : String(values.concurrency))}`,
    ...Object.keys(ROLE_DESCRIPTIONS).map(
      (role) => `${role}: ${editedSummary(config.models[role as keyof typeof config.models] ?? "unset", (roles as Record<string, string>)[role])}`,
    ),
  ].join(" · ")
  void context.ui.toast.show({ title: "Factory settings written", message: summary, variant: "success", duration: 6000 })
}

function editedSummary(current: string, next: string | undefined): string {
  return next === undefined || next === current ? current : `${current} → ${next}`
}
