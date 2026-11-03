import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { commandLabel, MODEL_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  LAND_STRATEGY_CONFIG_KEY,
} from "../src/commandText.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { LOCAL_FACTORY_SETTINGS } from "../src/git.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../src/modelPicker.ts"
import { DEFAULT_BASE_BRANCH } from "../src/types.ts"
import {
  command,
  commandRunHandler,
  configFile,
  passThrough,
  repository,
  startMainSession,
  textOf,
} from "./claudeBridgeHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-settings-picker-")

/** An answer that dismisses its dialog step, which rejects as the platform does. */
const DISMISSED: null = null

/** The concurrency the picker tests pick. */
const PICKED_CONCURRENCY = 3

/** The dialog steps a model picker has asked when its effort step is dismissed: role, model and effort. */
const STEPS_BEFORE_EFFORT_CANCEL = 3

/** One dialog step the picker asked: its question and its option labels. */
interface AskedStep {
  readonly question: string
  readonly options: readonly string[]
}

/**
 * Answers the mod's dialog steps in order: a label or typed text, or DISMISSED to reject the step.
 * Returns the steps asked, so each test checks what the person was offered at every step.
 */
function answerDialog(ctx: ModHookContext, answers: readonly (string | null)[]): AskedStep[] {
  const asked: AskedStep[] = []
  const queue = [...answers]
  ctx.ui.ask = (question, options) => {
    asked.push({ question, options })
    if (queue.length === 0) {
      return Promise.reject(new Error("unexpected dialog step"))
    }
    const answer = queue.shift()
    if (answer === DISMISSED) {
      return Promise.reject(new Error("dialog dismissed"))
    }
    return Promise.resolve(answer ?? "")
  }
  return asked
}

/** Runs `body` in a main-chat session over `root`, then ends the session so its loops settle. */
async function inSession(
  root: string,
  interactive: boolean,
  body: (session: Awaited<ReturnType<typeof startMainSession>>) => Promise<void>,
): Promise<void> {
  const session = await startMainSession(root, interactive)
  try {
    await body(session)
  } finally {
    await (
      session.hooks.get("session.end") as (
        ctx: ModHookContext,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(session.fake.ctx, { reason: "test" }, passThrough)
  }
}

/** The role a config text sets a model for, or undefined when it inherits. */
async function roleModel(
  root: string,
  role: keyof typeof ROLE_LABELS,
): Promise<string | undefined> {
  const text = await configFile(root)
  return text === undefined ? undefined : parseFactoryConfig(text).models[role]
}

test("a bare interactive /makina-model asks for the role, the model and the effort, then writes the pin", () =>
  withStateHome("claude-settings-picker-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Architect", "opus", "high"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe("Architect model set to opus#high; the chat model is unchanged.")
      expect(asked.map((step) => step.options)).toEqual([
        Object.values(ROLE_LABELS),
        [INHERIT_MODEL, "opus", "sonnet", "haiku"],
        ["low", "medium", "high", "xhigh"],
      ])
      expect(await roleModel(root, "architect")).toBe("opus#high")
    })
  }))

test("picking inherit for a role takes no effort step and restores the main chat model", () =>
  withStateHome("claude-settings-picker-inherit-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Architect", INHERIT_MODEL])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(
        "Architect model set to the main chat model; the chat model is unchanged.",
      )
      expect(asked).toHaveLength(2)
      expect(await roleModel(root, "architect")).toBeUndefined()
    })
  }))

test("a model typed under Other that already names its effort takes no effort step", () =>
  withStateHome("claude-settings-picker-typed-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Developer", "fable#max"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe("Developer model set to fable#max; the chat model is unchanged.")
      expect(asked).toHaveLength(2)
      expect(await roleModel(root, "developer")).toBe("fable#max")
    })
  }))

test("dismissing the role step of /makina-model writes nothing", () =>
  withStateHome("claude-settings-picker-cancel-role-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(1)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("dismissing the model step of /makina-model writes nothing", () =>
  withStateHome("claude-settings-picker-cancel-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Architect", DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(2)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("dismissing the effort step of /makina-model writes nothing", () =>
  withStateHome("claude-settings-picker-cancel-effort-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Architect", "sonnet", DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(STEPS_BEFORE_EFFORT_CANCEL)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("a model the picker passes on that the grammar refuses is refused by the engine, and nothing is written", () =>
  withStateHome("claude-settings-picker-refused-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      answerDialog(fake.ctx, ["Architect", "bogus", "high"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toContain("is not a Claude Code model reference")
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("the typed /makina-model form runs the engine unchanged and asks nothing", () =>
  withStateHome("claude-settings-picker-typed-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, {
        args: "architect sonnet#high",
      })
      expect(reply.text).toBe("Architect model set to sonnet#high; the chat model is unchanged.")
      expect(asked).toHaveLength(0)
      expect(await roleModel(root, "architect")).toBe("sonnet#high")
    })
  }))

test("a bare /makina-model outside an interactive session prints its usage and asks nothing", () =>
  withStateHome("claude-settings-picker-quiet-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, false, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toStartWith("Usage: /makina-model")
      expect(asked).toHaveLength(0)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("a bare interactive /makina-config asks for the setting, then the value, and writes it", () =>
  withStateHome("claude-settings-picker-config-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, String(PICKED_CONCURRENCY)])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${CONCURRENCY_CONFIG_KEY} set to ${PICKED_CONCURRENCY}.`)
      expect(asked[0]?.question).toContain(`base_branch = ${DEFAULT_BASE_BRANCH}`)
      expect(asked[0]?.options).toEqual([...CONFIG_EDIT_KEYS])
      expect(asked[1]?.options).toEqual(["1", "2", "3", "4"])
      const text = await configFile(root)
      expect(text === undefined ? undefined : parseFactoryConfig(text).concurrency).toBe(
        PICKED_CONCURRENCY,
      )
    })
  }))

test("a picked land strategy is written with the two strategies as its choices", () =>
  withStateHome("claude-settings-picker-land-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [LAND_STRATEGY_CONFIG_KEY, "merge"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${LAND_STRATEGY_CONFIG_KEY} set to merge.`)
      expect(asked[1]?.options).toEqual(["squash", "merge"])
    })
  }))

test("a picked base branch offers the default and main, and a typed branch is written", () =>
  withStateHome("claude-settings-picker-base-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [BASE_BRANCH_CONFIG_KEY, "release"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${BASE_BRANCH_CONFIG_KEY} set to release.`)
      expect(asked[1]?.options).toEqual([DEFAULT_BASE_BRANCH, "main"])
    })
  }))

test("dismissing the setting step of /makina-config writes nothing", () =>
  withStateHome("claude-settings-picker-cancel-setting-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [DISMISSED])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(CONFIG_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(1)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("dismissing the value step of /makina-config writes nothing", () =>
  withStateHome("claude-settings-picker-cancel-value-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, DISMISSED])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(CONFIG_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(2)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("a value the editor refuses is refused by the engine, and nothing is written", () =>
  withStateHome("claude-settings-picker-refused-config-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, "0"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toContain(`${CONCURRENCY_CONFIG_KEY} must be an integer >= 1`)
      expect(await configFile(root)).toBeUndefined()
    })
  }))

test("settings the engine cannot read open no picker and say why", () =>
  withStateHome("claude-settings-picker-unreadable-", async () => {
    const root = await repository(scratch)
    const settings = join(root, LOCAL_FACTORY_SETTINGS)
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, "concurrency = [\n")
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(asked).toHaveLength(0)
      expect(reply.text).not.toContain("cancelled")
      expect(await readFile(settings, "utf8")).toBe("concurrency = [\n")
    })
  }))

test("the typed /makina-config form runs the engine unchanged and asks nothing", () =>
  withStateHome("claude-settings-picker-typed-config-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, {
        args: `${CONCURRENCY_CONFIG_KEY} ${PICKED_CONCURRENCY}`,
      })
      expect(reply.text).toBe(`${CONCURRENCY_CONFIG_KEY} set to 3.`)
      expect(asked).toHaveLength(0)
    })
  }))
