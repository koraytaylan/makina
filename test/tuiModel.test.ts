import { expect, mock, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { DialogSelectOptions, KeymapCommand, ToastOptions } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { CONFIG_COMMAND_NAME, MODEL_RESET_COMMAND_NAME } from "../src/commandText.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { MODEL_ROLES, type ModelRole } from "../src/configModels.ts"
import { MODEL_ID_KEY, PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { INHERIT_MODEL } from "../src/modelPicker.ts"
import { READABLE_TOAST_DURATION_MS } from "../src/opencode/tuiCommand.ts"
import { registerRoleModelPickers } from "../src/opencode/tuiModel.ts"
import { scratchDirectories } from "./execution.ts"

/** The capitalized role name every picker title and toast shows. */
const roleLabel = (role: ModelRole) => role.charAt(0).toUpperCase() + role.slice(1)
const CHAT_MODEL = { [PROVIDER_ID_KEY]: "example", [MODEL_ID_KEY]: "chat", variant: "high" }
const CATALOG = [
  { [PROVIDER_ID_KEY]: "example", id: "small", name: "Small Model", enabled: true, variants: [] },
  {
    [PROVIDER_ID_KEY]: "openai",
    id: "team/large",
    name: "Large Model",
    enabled: true,
    variants: [{ id: "low" }, { id: "high" }],
  },
  {
    [PROVIDER_ID_KEY]: "example",
    id: "disabled",
    name: "Disabled Model",
    enabled: false,
    variants: [],
  },
]
const WITH_MODELS = `base_branch = "main"
[models]
developer = "example/developer" # Keep this
architect = "openai/team/large#low"
`
const WITH_ALL_MODELS = `# Repository settings
base_branch = "main"
[models]
architect = "openai/team/large#low"
developer = "openai/team/large#low"
reviewer = "openai/team/large#low"
orchestrator = "openai/team/large#low"
spawn = true
[caps] # Keep this
gate_iterations = 4
`

const scratch = scratchDirectories("makina-model-picker-")

interface FixtureOptions {
  text?: string
  nested?: boolean
  git?: boolean
  catalog?: typeof CATALOG | null
  answers?: Array<string | undefined>
}

async function fixtureLocation(options: FixtureOptions) {
  const root = await scratch()
  if (options.git !== false) {
    await gitOk(root, ["init", "-q", "-b", "main"])
  }
  const path = join(root, ".makina", "factory.toml")
  if (options.text !== undefined) {
    await mkdir(join(root, ".makina"))
    await writeFile(path, options.text)
  }
  let directory: string
  if (options.nested) {
    directory = join(root, "src")
  } else {
    directory = root
  }
  if (options.nested) {
    await mkdir(directory)
  }
  const location = { directory }
  return { root, path, location }
}

async function fixture(options: FixtureOptions = {}) {
  const { root, path, location } = await fixtureLocation(options)
  const dialogs: DialogSelectOptions<string>[] = []
  const answers = [...(options.answers ?? [])]
  const commands = new Map<string, KeymapCommand>()
  const completion = Promise.withResolvers<ToastOptions>()
  const sync = mock(() => Promise.resolve())
  const select = mock((input: DialogSelectOptions<string>) => {
    dialogs.push(input)
    return Promise.resolve(answers.shift())
  })
  const create = mock(() => Promise.resolve())
  const switchModel = mock(() => Promise.resolve())
  const setVariant = mock(() => true)
  const context = {
    location,
    data: {
      location: {
        default: () => location,
        model: {
          sync,
          list: () => {
            if (options.catalog === null) {
              return
            }
            return options.catalog ?? CATALOG
          },
        },
      },
    },
    client: { session: { create, switchModel } },
    keymap: {
      layer: (factory: () => { commands: KeymapCommand[] }) => {
        for (const command of factory().commands) {
          commands.set(command.id ?? "", command)
        }
      },
    },
    ui: {
      model: { current: () => CHAT_MODEL, variant: { set: setVariant } },
      dialog: { select },
      toast: { show: (input: ToastOptions) => completion.resolve(input) },
    },
  } as unknown as TuiContext
  registerRoleModelPickers(context)
  return {
    root,
    path,
    location,
    dialogs,
    commands,
    completion: completion.promise,
    context,
    sync,
    select,
    create,
    switchModel,
    setVariant,
  }
}

function run(
  h: Awaited<ReturnType<typeof fixture>>,
  role: ModelRole = "architect",
): Promise<ToastOptions> {
  h.commands.get(`makina.${role}-model`)?.run()
  return h.completion
}

test("registers a palette and slash command without a model turn", async () => {
  const h = await fixture()
  expect(h.commands.get("makina.architect-model")).toMatchObject({
    title: "Makina Architect model",
    palette: true,
    slash: { name: "makina-architect-model" },
  })
  expect(h.create).not.toHaveBeenCalled()
})

test("searches enabled models by name/provider/id, selects a variant, and changes only the role", async () => {
  const h = await fixture({
    text: WITH_MODELS,
    nested: true,
    answers: ["openai/team/large", "high"],
  })
  expect(await run(h)).toMatchObject({ title: "Architect model saved", variant: "success" })
  expect(h.sync).toHaveBeenCalledWith(h.location)
  const [picker] = h.dialogs
  expect(picker?.current).toBe("openai/team/large")
  expect(picker?.options.map((option) => option.value)).toEqual([
    INHERIT_MODEL,
    "example/small",
    "openai/team/large",
  ])
  expect(picker?.options[2]).toMatchObject({
    title: "Large Model",
    description: "openai/team/large",
    category: "openai",
  })
  expect(picker?.search?.("OPENAI", picker.options).map((option) => option.value)).toEqual([
    "openai/team/large",
  ])
  expect(picker?.search?.("small model", picker.options).map((option) => option.value)).toEqual([
    "example/small",
  ])
  expect(picker?.search?.("team/large", picker.options).map((option) => option.value)).toEqual([
    "openai/team/large",
  ])
  expect(h.dialogs[1]).toMatchObject({ title: "Architect variant · Large Model", current: "low" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS.replace("#low", "#high"))
  expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
  expect(h.create).not.toHaveBeenCalled()
  expect(h.switchModel).not.toHaveBeenCalled()
  expect(h.setVariant).not.toHaveBeenCalled()
})

test("creates a models table for a model without variants", async () => {
  const h = await fixture({ answers: ["example/small"] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(h.dialogs).toHaveLength(1)
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe("example/small")
  // Saved through the shared atomic writer: no temporary sibling survives.
  expect((await readdir(join(h.path, ".."))).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

test("saves a model id containing a provider tag such as ':'", async () => {
  const catalog = [
    {
      [PROVIDER_ID_KEY]: "ollama-cloud",
      id: "deepseek-v4.1-flash:1017",
      name: "DeepSeek Flash",
      enabled: true,
      variants: [{ id: "low" }, { id: "max" }],
    },
  ]
  const h = await fixture({ catalog, answers: ["ollama-cloud/deepseek-v4.1-flash:1017", "max"] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe(
    "ollama-cloud/deepseek-v4.1-flash:1017#max",
  )
})

test("orders picker options by code unit regardless of the host locale", async () => {
  const model = (providerId: string, id: string, name: string) => ({
    [PROVIDER_ID_KEY]: providerId,
    id,
    name,
    enabled: true,
    variants: [],
  })
  const h = await fixture({
    catalog: [
      model("alpha", "lower", "lower"),
      model("Zeta", "b", "beta"),
      model("Zeta", "a", "Beta"),
      model("Zeta", "c", "Beta"),
    ],
  })
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  // Locale collation would put "alpha" first and fold the case of "beta"/"Beta".
  expect(h.dialogs[0]?.options.map((option) => option.value)).toEqual([
    INHERIT_MODEL,
    "Zeta/a",
    "Zeta/c",
    "Zeta/b",
    "alpha/lower",
  ])
})

test("cancelling the first selector creates no configuration", async () => {
  const h = await fixture()
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("cancelling the variant selector leaves existing configuration untouched", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", undefined] })
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS)
})

test("inheritance removes only the architect override even with an empty catalog", async () => {
  const h = await fixture({ text: WITH_MODELS, catalog: [], answers: [INHERIT_MODEL] })
  expect(await run(h)).toMatchObject({ message: "Use main chat model · chat model unchanged" })
  const config = parseFactoryConfig(await readFile(h.path, "utf8"))
  expect(config.models.architect).toBeUndefined()
  expect(config.models.developer).toBe("example/developer")
  expect(h.dialogs[0]?.options.map((option) => option.value)).toEqual([INHERIT_MODEL])
})

test("choosing the existing override does not rewrite configuration", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", "low"] })
  expect(await run(h)).toMatchObject({ message: "Architect model unchanged" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS)
})

test("choosing inheritance without an override creates no file", async () => {
  const h = await fixture({ answers: [INHERIT_MODEL] })
  expect(await run(h)).toMatchObject({ message: "Architect model unchanged" })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("the default variant removes a previous variant suffix", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", ""] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe(
    "openai/team/large",
  )
})

test("rejects a model or variant outside the displayed enabled inventory", async () => {
  const h = await fixture({ answers: ["example/disabled"] })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Selected model is unavailable — nothing written.",
  })
  expect(await Bun.file(h.path).exists()).toBe(false)
  const variant = await fixture({ answers: ["openai/team/large", "unknown"] })
  expect(await run(variant)).toMatchObject({
    variant: "error",
    message: "Selected variant is unavailable — nothing written.",
  })
  expect(await Bun.file(variant.path).exists()).toBe(false)
})

test("invalid configuration fails before syncing models or opening a dialog", async () => {
  const h = await fixture({ text: "concurrency = 0\n" })
  expect(await run(h)).toMatchObject({ variant: "error" })
  expect(h.sync).not.toHaveBeenCalled()
  expect(h.select).not.toHaveBeenCalled()
  expect(await readFile(h.path, "utf8")).toBe("concurrency = 0\n")
})

test("non-repository locations fail before loading the model catalog", async () => {
  const h = await fixture({ git: false })
  expect(await run(h)).toMatchObject({ variant: "error" })
  expect(h.sync).not.toHaveBeenCalled()
  expect(h.select).not.toHaveBeenCalled()
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("unavailable catalogs and catalog errors leave settings untouched", async () => {
  const h = await fixture({ catalog: null })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Model catalog unavailable — nothing written.",
  })
  expect(h.select).not.toHaveBeenCalled()
  const failed = await fixture()
  failed.sync.mockImplementation(() => Promise.reject(new Error("Catalog refresh failed")))
  expect(await run(failed)).toMatchObject({ variant: "error", message: "Catalog refresh failed" })
  expect(failed.select).not.toHaveBeenCalled()
})

test("re-reads configuration after the dialog to preserve concurrent unrelated edits", async () => {
  const h = await fixture({ text: WITH_MODELS })
  h.select.mockImplementation(async (input) => {
    h.dialogs.push(input)
    await writeFile(h.path, `concurrency = 4\n${WITH_MODELS}`)
    return "example/small"
  })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(await readFile(h.path, "utf8")).toBe(
    `concurrency = 4\n${WITH_MODELS.replace("openai/team/large#low", "example/small")}`,
  )
})

test("falls back to the documented default location when no explicit location exists", async () => {
  const h = await fixture({ answers: ["example/small"] })
  const context = { ...h.context, location: undefined }
  registerRoleModelPickers(context)
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(h.sync).toHaveBeenCalledWith(h.location)
})

test("refuses unsupported table syntax without changing existing settings", async () => {
  const text = 'models.architect = "example/old"\n'
  const h = await fixture({ text, answers: ["example/small"] })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Use a [models] table before editing the architect model.",
  })
  expect(await readFile(h.path, "utf8")).toBe(text)
})

test.each(MODEL_ROLES)("%s registers matching slash and palette commands", async (role) => {
  const h = await fixture()
  expect(h.commands.get(`makina.${role}-model`)).toMatchObject({
    title: `Makina ${roleLabel(role)} model`,
    palette: true,
    slash: { name: `makina-${role}-model` },
  })
  expect(h.commands.size).toBe(MODEL_ROLES.length + 1)
})

test("registers one command that removes every role model preference", async () => {
  const h = await fixture({ text: WITH_ALL_MODELS })
  expect(h.commands.get("makina.model-reset")).toMatchObject({
    title: "Makina model reset",
    palette: true,
    slash: { name: MODEL_RESET_COMMAND_NAME },
  })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({ title: "Makina models reset", variant: "success" })
  const config = parseFactoryConfig(await readFile(h.path, "utf8"))
  expect(config.models).toEqual({})
  const text = await readFile(h.path, "utf8")
  expect(text).toContain("[caps] # Keep this")
  expect(text).not.toContain("architect =")
  expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
  expect(h.setVariant).not.toHaveBeenCalled()
})

test("model reset is a no-op when no role preferences exist", async () => {
  const h = await fixture({ text: 'base_branch = "main"\n' })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({
    message: "No role model preferences to remove; every role already inherits",
    variant: "info",
  })
  expect(await readFile(h.path, "utf8")).toBe('base_branch = "main"\n')
})

test.each(MODEL_ROLES)(
  "%s saves its selected variant without changing another role or the chat",
  async (role) => {
    const h = await fixture({ text: WITH_ALL_MODELS, answers: ["openai/team/large", "high"] })
    const label = roleLabel(role)
    expect(await run(h, role)).toMatchObject({ title: `${label} model saved`, variant: "success" })
    expect(h.dialogs[0]).toMatchObject({
      title: `Makina ${label} model`,
      current: "openai/team/large",
    })
    expect(h.dialogs[1]).toMatchObject({ title: `${label} variant · Large Model`, current: "low" })
    expect(await readFile(h.path, "utf8")).toBe(
      WITH_ALL_MODELS.replace(
        `${role} = "openai/team/large#low"`,
        `${role} = "openai/team/large#high"`,
      ),
    )
    expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
    expect(h.create).not.toHaveBeenCalled()
    expect(h.switchModel).not.toHaveBeenCalled()
    expect(h.setVariant).not.toHaveBeenCalled()
  },
)

test.each(MODEL_ROLES)("%s restores inheritance without removing another role", async (role) => {
  const h = await fixture({ text: WITH_ALL_MODELS, answers: [INHERIT_MODEL] })
  expect(await run(h, role)).toMatchObject({ variant: "success" })
  expect(await readFile(h.path, "utf8")).toBe(
    WITH_ALL_MODELS.replace(`${role} = "openai/team/large#low"\n`, ""),
  )
})

test.each(MODEL_ROLES)(
  "%s cancellation at either selector leaves all settings untouched",
  async (role) => {
    const first = await fixture({ text: WITH_ALL_MODELS })
    expect(await run(first, role)).toMatchObject({ message: "Cancelled — nothing written" })
    expect(await readFile(first.path, "utf8")).toBe(WITH_ALL_MODELS)
    const variant = await fixture({
      text: WITH_ALL_MODELS,
      answers: ["openai/team/large", undefined],
    })
    expect(await run(variant, role)).toMatchObject({ message: "Cancelled — nothing written" })
    expect(await readFile(variant.path, "utf8")).toBe(WITH_ALL_MODELS)
  },
)

test.each(MODEL_ROLES)("%s reports errors with the corresponding role label", async (role) => {
  const h = await fixture({ text: "concurrency = 0\n" })
  expect(await run(h, role)).toMatchObject({
    title: `${roleLabel(role)} model failed`,
    variant: "error",
  })
  expect(h.select).not.toHaveBeenCalled()
  expect(await readFile(h.path, "utf8")).toBe("concurrency = 0\n")
})

test.each(MODEL_ROLES)(
  `%s refuses a non-repository location like /${CONFIG_COMMAND_NAME}, before any read or write`,
  async (role) => {
    const h = await fixture({ git: false })
    expect(await run(h, role)).toEqual({
      title: `${roleLabel(role)} model refused`,
      message: `${h.location.directory} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    expect(h.sync).not.toHaveBeenCalled()
    expect(h.select).not.toHaveBeenCalled()
    expect(await Bun.file(h.path).exists()).toBe(false)
  },
)

test("model reset refuses a non-repository location before any read or write", async () => {
  const h = await fixture({ git: false })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({
    title: "Makina model reset refused",
    message: `${h.location.directory} is not a git repository — the factory works inside git repositories only`,
    variant: "error",
  })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test.each(["developer", "reviewer"] as const)(
  "%s does not borrow the architect's selected variant",
  async (role) => {
    const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", ""] })
    expect(await run(h, role)).toMatchObject({ variant: "success" })
    expect(h.dialogs[1]?.current).toBe("")
    expect(parseFactoryConfig(await readFile(h.path, "utf8")).models).toEqual({
      ...parseFactoryConfig(WITH_MODELS).models,
      [role]: "openai/team/large",
    })
  },
)
