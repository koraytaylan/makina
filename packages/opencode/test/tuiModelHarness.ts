import { mock } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ModelRole } from "@makina/core/configModels.ts"
import { MODEL_ID_KEY, PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { removeFixtures, scratchInto } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import type { DialogSelectOptions, KeymapCommand, ToastOptions } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { registerRoleModelPickers } from "../src/tuiModel.ts"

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

const pickerFixtures: string[] = []
const scratch = scratchInto(pickerFixtures, "makina-model-picker-")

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

/**
 * Bound on a wait for a command's outcome, which reads and writes the settings first: below the suite's 20 s per-test
 * limit, so a hang is named.
 */
const OUTCOME_WAIT_MS = 15_000

/** The capitalized role name every picker title and toast shows. */
export const roleLabel = (role: ModelRole) => role.charAt(0).toUpperCase() + role.slice(1)
export const CHAT_MODEL = { [PROVIDER_ID_KEY]: "example", [MODEL_ID_KEY]: "chat", variant: "high" }

export const WITH_MODELS = `base_branch = "main"
[models]
developer = "example/developer" # Keep this
architect = "openai/team/large#low"
`
export const WITH_ALL_MODELS = `# Repository settings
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

export async function fixture(options: FixtureOptions = {}) {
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

/** The toast `h`'s command ends with, bounded by {@link OUTCOME_WAIT_MS}. */
export function outcome<Outcome>(h: { completion: Promise<Outcome> }): Promise<Outcome> {
  return within(h.completion, "the command's outcome", OUTCOME_WAIT_MS)
}

export function run(
  h: Awaited<ReturnType<typeof fixture>>,
  role: ModelRole = "architect",
): Promise<ToastOptions> {
  h.commands.get(`makina.${role}-model`)?.run()
  return outcome(h)
}

/** Removes the picker fixtures a test file created, once that file's test has finished. */
export function removePickerFixtures(): Promise<void> {
  return removeFixtures(pickerFixtures.splice(0))
}
