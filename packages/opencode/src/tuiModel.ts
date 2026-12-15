import { MODEL_COMMAND_NAME, MODEL_RESET_COMMAND_NAME } from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import {
  loadFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "@makina/core/config.ts"
import { editedAllRoleModels, editedRoleModel } from "@makina/core/configModelEdit.ts"
import { MODEL_ROLES, type ModelRole } from "@makina/core/configModels.ts"
import { PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { INHERIT_MODEL, ROLE_LABELS, searchModelOptions } from "@makina/core/modelPicker.ts"
import type { DialogSelectOption } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { ModelRef } from "./modelGrammar.ts"
import {
  invokingLocation,
  type MakinaCommandSpec,
  READABLE_TOAST_DURATION_MS,
  registerMakinaCommands,
  requireRepositoryRoot,
  showCancelledToast,
} from "./tuiCommand.ts"

/** The documented model catalog fields needed by the role picker. */
interface CatalogModel {
  id: string
  [PROVIDER_ID_KEY]: string
  name: string
  enabled: boolean
  variants: readonly { id: string }[]
}

/** Register the role models overview, matching per-role pickers and an all-roles reset using documented CLI plugin APIs. */
function registerRoleModelPickers(context: TuiContext): void {
  registerMakinaCommands(context, [
    roleModelsCommand(),
    ...MODEL_ROLES.map(roleModelCommand),
    modelResetCommand(),
  ])
}

function roleModelsCommand(): MakinaCommandSpec {
  return {
    id: "makina.model",
    title: "Makina models",
    slash: MODEL_COMMAND_NAME,
    failureTitle: "Makina models failed",
    run: runRoleModels,
  }
}

/** The overview's close option, which leaves every role's model as it is. */
const MODELS_DONE = "done"

/**
 * Show every role with its selected model in one dialog. Picking a role runs its model picker,
 * then the overview reopens on that role with the new selection, until it is closed.
 */
async function runRoleModels(context: TuiContext): Promise<void> {
  const root = await requireRepositoryRoot(context, "Makina models refused")
  if (!root) {
    return
  }
  await showRoleModels(context, root, undefined)
}

async function showRoleModels(
  context: TuiContext,
  root: string,
  focus: ModelRole | undefined,
): Promise<void> {
  const config = await loadFactoryConfig(root, { apply: false })
  const choice = await context.ui.dialog.select({
    title: "Makina models",
    current: focus,
    options: [
      ...MODEL_ROLES.map((role) => ({
        title: ROLE_LABELS[role],
        value: role,
        description: config.models[role] ?? "Use main chat model",
      })),
      { title: "Done", value: MODELS_DONE, description: "Close; no model is changed" },
    ],
  })
  const picked = MODEL_ROLES.find((role) => role === choice)
  if (picked === undefined) {
    return
  }
  await editRoleModel(context, root, picked)
  return showRoleModels(context, root, picked)
}

function roleModelCommand(role: ModelRole): MakinaCommandSpec {
  return {
    id: `makina.${role}-model`,
    title: `Makina ${ROLE_LABELS[role]} model`,
    slash: `makina-${role}-model`,
    failureTitle: `${ROLE_LABELS[role]} model failed`,
    run: (current) => runRoleModelPicker(current, role),
  }
}

function modelResetCommand(): MakinaCommandSpec {
  return {
    id: "makina.model-reset",
    title: "Makina model reset",
    slash: MODEL_RESET_COMMAND_NAME,
    failureTitle: "Makina model reset failed",
    run: resetRoleModels,
  }
}

/** Remove every role override in one edit so all roles inherit the main chat model. */
async function resetRoleModels(context: TuiContext): Promise<void> {
  const root = await requireRepositoryRoot(context, "Makina model reset refused")
  if (!root) {
    return
  }
  const text = await readFactoryConfigText(root)
  const preview = editedAllRoleModels(text)
  if (preview === text) {
    context.ui.toast.show({
      message: "No role model preferences to remove; every role already inherits",
      variant: "info",
    })
    return
  }
  const confirmed = await context.ui.dialog.confirm({
    title: "Reset all role models?",
    message: "Removes every [models] override so all roles inherit the main chat selection.",
    label: { confirm: "Reset ✓", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    showCancelledToast(context)
    return
  }
  const latest = await readFactoryConfigText(root)
  const next = editedAllRoleModels(latest)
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
  await editRoleModel(context, root, role)
}

/** Pick one role's model and variant, writing only that role; cancelling writes nothing. */
async function editRoleModel(context: TuiContext, root: string, role: ModelRole): Promise<void> {
  const location = invokingLocation(context)
  const config = await loadFactoryConfig(root, { apply: false })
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
    search: searchModelOptions,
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
  let choice: string
  if (current?.split("#")[0] === reference) {
    choice = current.split("#")[1] ?? ""
  } else {
    choice = ""
  }
  const variant = await context.ui.dialog.select({
    title: `${ROLE_LABELS[role]} variant · ${model.name}`,
    current: choice,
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
  if (variant === "") {
    return reference
  }
  return `${reference}#${variant}`
}

export { registerRoleModelPickers }

/** The model the host has selected right now as a session model reference, when one is complete. */
export function selectedModelRef(context: TuiContext): ModelRef | undefined {
  const current = context.ui.model.current()
  if (!(current?.providerID && current.modelID)) {
    return undefined
  }
  if (current.variant === undefined) {
    return { [PROVIDER_ID_KEY]: current.providerID, id: current.modelID }
  }
  return {
    [PROVIDER_ID_KEY]: current.providerID,
    id: current.modelID,
    variant: current.variant,
  }
}

/**
 * Refuse a session creation that has no selected model, for long enough to
 * read the reason; every refusal of the same kind stays on screen alike.
 */
export function showModelRequiredToast(context: TuiContext, message: string): void {
  context.ui.toast.show({
    title: "Select a model first",
    message,
    variant: "error",
    duration: READABLE_TOAST_DURATION_MS,
  })
}
