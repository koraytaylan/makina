import type { DialogSelectOption, KeymapCommand } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { compareCodeUnits } from "./compare.ts"
import {
  MODEL_ROLES,
  type ModelRole,
  parseFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "./config.ts"
import { editedAllRoleModels, editedRoleModel } from "./configModelEdit.ts"
import {
  invokingLocation,
  makinaCommand,
  requireRepositoryRoot,
  showCancelledToast,
} from "./tuiCommand.ts"

const INHERIT_MODEL = "inherit"
const ROLE_LABELS: Record<ModelRole, string> = {
  architect: "Architect",
  developer: "Developer",
  orchestrator: "Orchestrator",
  reviewer: "Reviewer",
}

/** The documented model catalog fields needed by the role picker. */
interface CatalogModel {
  id: string
  providerID: string
  name: string
  enabled: boolean
  variants: readonly { id: string }[]
}

/** Register matching per-role pickers plus an all-roles reset using documented CLI plugin APIs. */
function registerRoleModelPickers(context: TuiContext): void {
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      ...MODEL_ROLES.map((role) => roleModelCommand(context, role)),
      modelResetCommand(context),
    ],
  }))
}

function roleModelCommand(context: TuiContext, role: ModelRole): KeymapCommand {
  return makinaCommand(context, {
    id: `makina.${role}-model`,
    title: `Makina ${ROLE_LABELS[role]} model`,
    slash: `makina-${role}-model`,
    failureTitle: `${ROLE_LABELS[role]} model failed`,
    run: (current) => runRoleModelPicker(current, role),
  })
}

function modelResetCommand(context: TuiContext): KeymapCommand {
  return makinaCommand(context, {
    id: "makina.model-reset",
    title: "Makina model reset",
    slash: "makina-model-reset",
    failureTitle: "Makina model reset failed",
    run: resetRoleModels,
  })
}

/** Remove every role override in one edit so all roles inherit the main chat model. */
async function resetRoleModels(context: TuiContext): Promise<void> {
  const root = await requireRepositoryRoot(context, "Makina model reset refused")
  if (!root) {
    return
  }
  const text = await readFactoryConfigText(root)
  const next = editedAllRoleModels(text)
  if (next === text) {
    context.ui.toast.show({
      message: "No role model preferences to remove; every role already inherits",
      variant: "info",
    })
    return
  }
  await writeFactoryConfigText(root, next)
  context.ui.toast.show({
    title: "Makina models reset",
    message: "All roles use the main chat selection · chat model unchanged",
    variant: "success",
  })
}

async function runRoleModelPicker(context: TuiContext, role: ModelRole): Promise<void> {
  const root = await requireRepositoryRoot(context, `${ROLE_LABELS[role]} model refused`)
  if (!root) {
    return
  }
  const location = invokingLocation(context)
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  await context.data.location.model.sync(location)
  const catalog = context.data.location.model.list(location)
  if (!catalog) {
    throw new Error("Model catalog unavailable — nothing written.")
  }
  const selected = await pickRoleModel(context, role, catalog, config.models[role])
  if (selected === undefined) {
    showCancelledToast(context)
    return
  }
  // Re-read after the dialogs so unrelated edits made while selecting are retained.
  const text = await readFactoryConfigText(root)
  const next = editedRoleModel(text, role, selected)
  if (next === text) {
    context.ui.toast.show({ message: `${ROLE_LABELS[role]} model unchanged`, variant: "info" })
    return
  }
  await writeFactoryConfigText(root, next)
  context.ui.toast.show({
    title: `${ROLE_LABELS[role]} model saved`,
    message: `${selected ?? "Use main chat model"} · chat model unchanged`,
    variant: "success",
  })
}

async function pickRoleModel(
  context: TuiContext,
  role: ModelRole,
  catalog: readonly CatalogModel[],
  current: string | undefined,
): Promise<string | null | undefined> {
  const models = catalog.filter((candidate) => candidate.enabled).toSorted(compareModels)
  const selected = await context.ui.dialog.select({
    title: `Makina ${ROLE_LABELS[role]} model`,
    placeholder: "Search models or providers…",
    current: current?.split("#")[0] ?? INHERIT_MODEL,
    options: modelOptions(models),
    search: searchModels,
  })
  if (selected === undefined) {
    return undefined
  }
  if (selected === INHERIT_MODEL) {
    return null
  }
  const model = models.find((candidate) => modelReference(candidate) === selected)
  if (!model) {
    throw new Error("Selected model is unavailable — nothing written.")
  }
  return pickVariant(context, role, model, current)
}

function modelReference(model: CatalogModel): string {
  return `${model.providerID}/${model.id}`
}

function compareModels(left: CatalogModel, right: CatalogModel): number {
  return (
    compareCodeUnits(left.providerID, right.providerID) ||
    compareCodeUnits(left.name, right.name) ||
    compareCodeUnits(left.id, right.id)
  )
}

function modelOptions(models: readonly CatalogModel[]): DialogSelectOption<string>[] {
  return [
    {
      title: "Use main chat model",
      value: INHERIT_MODEL,
      description: "Inherit the main chat’s selected model and variant for each run",
    },
    ...models.map((model) => ({
      title: model.name,
      value: modelReference(model),
      description: modelReference(model),
      category: model.providerID,
    })),
  ]
}

function searchModels(
  query: string,
  options: readonly DialogSelectOption<string>[],
): readonly DialogSelectOption<string>[] {
  const search = query.trim().toLowerCase()
  return options.filter((option) =>
    `${option.title} ${option.description ?? ""} ${option.category ?? ""}`
      .toLowerCase()
      .includes(search),
  )
}

async function pickVariant(
  context: TuiContext,
  role: ModelRole,
  model: CatalogModel,
  current: string | undefined,
): Promise<string | undefined> {
  const reference = modelReference(model)
  if (model.variants.length === 0) {
    return reference
  }
  const variant = await context.ui.dialog.select({
    title: `${ROLE_LABELS[role]} variant · ${model.name}`,
    current: current?.split("#")[0] === reference ? (current.split("#")[1] ?? "") : "",
    options: [
      { title: "Model default", value: "", description: "Use this model’s default settings" },
      ...model.variants.map((item) => ({ title: item.id, value: item.id })),
    ],
  })
  if (variant === undefined) {
    return undefined
  }
  if (variant !== "" && !model.variants.some((item) => item.id === variant)) {
    throw new Error("Selected variant is unavailable — nothing written.")
  }
  return variant === "" ? reference : `${reference}#${variant}`
}

export { registerRoleModelPickers }
