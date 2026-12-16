/**
 * One real OpenCode under tmux, isolated from the person's own: its configuration, data, state
 * and cache live under the scenario's root, its one provider is the scripted model, and its
 * plugin entries load the plugin folder the scenario names. Nothing of the person's OpenCode
 * sessions, settings or Makina state is read or written, except its installed plugin packages,
 * which are linked read-only.
 */

import { existsSync } from "node:fs"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { OPENCODE_PACKAGE } from "@makina/cli/snapshotRuntime.ts"
import { PLAN_SLUG, pollUntil, run } from "./liveSession.ts"

const SESSION = "opencode"
const WIDTH = 170
const HEIGHT = 50
const READY_TIMEOUT_MS = 60_000
const SETTLE_MS = 1500
/** The prompt's placeholder, on screen once the TUI takes input. */
const READY_TEXT = "Ask anything"
/** The scripted provider and its one model, as OpenCode names them. */
const SCRIPTED_MODEL = "scripted/model"
/** The provider option that names its endpoint, as OpenCode spells it. */
const BASE_URL_KEY = "baseURL"
/** The person's OpenCode plugin packages, which the isolated configuration links instead of installing. */
const INSTALLED_PACKAGES = join(homedir(), ".config", "opencode", "node_modules")

interface OpenCodeOptions {
  /** The scenario's root; the isolated OpenCode lives under `<root>/opencode`. */
  readonly root: string
  readonly modelUrl: string
  /** The plugin folder whose `packages/opencode/index.ts` and `packages/opencode/tui.ts` the session loads. */
  readonly plugin: string
}

/** The OpenCode settings: the scripted model as the only provider and the main chat's model. */
function settings(modelUrl: string): string {
  const [provider = "", model = ""] = SCRIPTED_MODEL.split("/")
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: SCRIPTED_MODEL,
    provider: {
      [provider]: {
        npm: "@ai-sdk/anthropic",
        name: "Scripted",
        options: { [BASE_URL_KEY]: `${modelUrl}/v1`, apiKey: "scripted" },
        models: { [model]: { name: "Scripted model" } },
      },
    },
  })
}

class OpenCodeSession {
  readonly options: OpenCodeOptions
  readonly repo: string
  private readonly home: string
  private readonly socket: string

  constructor(options: OpenCodeOptions, repo: string) {
    this.options = options
    this.repo = repo
    this.home = join(options.root, "opencode")
    this.socket = join(options.root, "opencode.sock")
  }

  private tmux(...args: string[]): string {
    return run(["tmux", "-S", this.socket, ...args])
  }

  /** The isolated directories OpenCode and the plugin's state live in, as their environment names them. */
  private environment(): [name: string, directory: string][] {
    return [
      ["XDG_CONFIG_HOME", join(this.home, "config")],
      ["XDG_DATA_HOME", join(this.home, "data")],
      ["XDG_STATE_HOME", join(this.home, "state")],
      ["XDG_CACHE_HOME", join(this.home, "cache")],
    ]
  }

  /** The isolated OpenCode's session database. */
  database(): string {
    return join(this.home, "data", "opencode", "opencode.db")
  }

  /** Writes the isolated configuration and plugin entries, starts the TUI and waits for its prompt. */
  async start(): Promise<void> {
    if (!existsSync(INSTALLED_PACKAGES)) {
      throw new Error(`OpenCode's plugin packages are not installed at ${INSTALLED_PACKAGES}`)
    }
    await rm(this.home, { recursive: true, force: true })
    const config = join(this.home, "config", "opencode")
    const entries = join(config, "plugins", "makina")
    await mkdir(entries, { recursive: true })
    await symlink(INSTALLED_PACKAGES, join(config, "node_modules"), "dir")
    await writeFile(join(config, "opencode.jsonc"), settings(this.options.modelUrl))
    await Promise.all(
      ["index", "tui"].map((entry) => {
        const source = join(this.options.plugin, OPENCODE_PACKAGE, `${entry}.ts`)
        const text = `import plugin from ${JSON.stringify(source)}\nexport default plugin\n`
        return writeFile(join(entries, `${entry}.ts`), text)
      }),
    )
    const variables = this.environment()
      .map(([name, value]) => `${name}='${value}'`)
      .join(" ")
    const command = `${variables} opencode --standalone '${this.repo}'; sleep 3000`
    const size = ["-x", String(WIDTH), "-y", String(HEIGHT)]
    this.tmux("new-session", "-d", "-s", SESSION, ...size, "-c", this.repo, command)
    const ready = await pollUntil(READY_TIMEOUT_MS, () => this.screen().includes(READY_TEXT))
    if (!ready) {
      throw new Error(`no OpenCode prompt within ${READY_TIMEOUT_MS} ms:\n${this.screen()}`)
    }
    await Bun.sleep(SETTLE_MS)
  }

  /** The pane as text. */
  screen(): string {
    return this.tmux("capture-pane", "-p", "-t", SESSION)
  }

  /** Types a slash command and submits it: the first Enter picks it from the list, the second sends it. */
  async command(text: string): Promise<void> {
    this.tmux("send-keys", "-t", SESSION, "-l", text)
    await Bun.sleep(SETTLE_MS)
    this.tmux("send-keys", "-t", SESSION, "Enter")
    await Bun.sleep(SETTLE_MS)
    this.tmux("send-keys", "-t", SESSION, "Enter")
  }

  /** The run's phase now: `none` before it starts. */
  async phase(): Promise<string> {
    const path = join(this.repo, ".makina", "factory", PLAN_SLUG, "state.json")
    if (!existsSync(path)) {
      return "none"
    }
    try {
      return String(((await Bun.file(path).json()) as { phase?: unknown }).phase)
    } catch {
      return "none"
    }
  }

  /** Ends the private tmux server, and the OpenCode in it. */
  stop(): void {
    this.tmux("kill-server")
  }
}

export { OpenCodeSession, SCRIPTED_MODEL }
