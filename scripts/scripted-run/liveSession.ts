/**
 * The disposable repository and the real Claude Code a scripted run drives: the fixture rebuilt
 * identically each time, and one tmux session on a private socket. A key is sent only after the screen
 * it is meant for was read back.
 */

import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { forEachSequentially, REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import fixture from "./fixture.json" with { type: "json" }

const SESSION = "scripted"
const WIDTH = 170
const HEIGHT = 50
const POLL_MS = 250
const MS_PER_SECOND = 1000
const READY_TIMEOUT_MS = 60_000
const SETTLE_MS = 1500
const EXIT_SETTLE_MS = 5000
const PLAN_SLUG = "0001-numeric-toolkit"
const FIXED_DATE = "2026-01-01T00:00:00Z"
const AUTHOR_DATE_KEY = "GIT_AUTHOR_DATE"
const COMMITTER_DATE_KEY = "GIT_COMMITTER_DATE"
const MODEL_URL_KEY = "ANTHROPIC_BASE_URL"
const PLUGIN_DIRECTORIES_KEY = "CLAUDE_CODE_PLUGIN_DIRS"
const NO_BREAK_SPACE = "\u00a0"
const PROMPT_LINE = /^❯ *(?:Try ".*)?$/mu
const TRUST_QUESTION = "trust this folder"

/** What one live session runs against. */
interface LiveOptions {
  readonly root: string
  readonly modelUrl: string
  readonly tag: string
  /** Replaces the plugin folders for this session only; the person's own settings stay. */
  readonly pluginDirectories?: readonly string[]
}

/** Polls until `ready` holds, or says it never did. */
function pollUntil(timeoutMs: number, ready: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return repeatSequentially<boolean>(async () => {
    if (await ready()) {
      return true
    }
    if (Date.now() > deadline) {
      return false
    }
    await Bun.sleep(POLL_MS)
    return REPEAT
  })
}

/** Runs one program to its end and returns its output, throwing when it fails. */
function run(command: readonly string[], cwd?: string, env?: Record<string, string>): string {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (!result.success) {
    throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`)
  }
  return result.stdout.toString()
}

/** Writes one fixture layer into the repository. */
async function writeLayer(repo: string, files: Record<string, string>): Promise<void> {
  await forEachSequentially(Object.entries(files), async ([path, content]) => {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), content)
  })
}

/** Rebuilds the fixture repository, its commits identical from run to run. */
async function rebuildFixture(root: string): Promise<string> {
  const repo = join(root, "repo")
  await rm(repo, { recursive: true, force: true })
  await mkdir(repo, { recursive: true })
  const env = { [AUTHOR_DATE_KEY]: FIXED_DATE, [COMMITTER_DATE_KEY]: FIXED_DATE }
  const git = (...args: string[]): string => run(["git", ...args], repo, env)
  const commit = async (files: Record<string, string>, message: string): Promise<void> => {
    await writeLayer(repo, files)
    git("add", "-A")
    git("commit", "-q", "-m", message)
  }
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Makina Fixture")
  git("config", "user.email", "fixture@example.invalid")
  git("config", "commit.gpgsign", "false")
  git("config", "core.hooksPath", "/dev/null")
  git("commit", "-q", "--allow-empty", "-m", "chore: initial commit")
  git("switch", "-q", "-c", "develop")
  await commit(fixture.base, "feat: add the greeting module, its test and the plan probes")
  await commit(fixture.scaffold, "chore(makina): initialize plan scaffold")
  await commit(fixture.plan, `docs(plans): approve ${PLAN_SLUG}`)
  await writeFile(join(repo, ".makina", "factory.toml"), "concurrency = 3\n")
  return repo
}

/** One real Claude Code under tmux. */
class LiveSession {
  readonly options: LiveOptions
  readonly socket: string
  readonly debugLog: string
  readonly repo: string

  constructor(options: LiveOptions, repo: string) {
    this.options = options
    this.repo = repo
    this.socket = join(options.root, "scripted-tmux.sock")
    this.debugLog = join(options.root, "tmp", `${options.tag}-debug.log`)
  }

  private tmux(...args: string[]): string {
    return run(["tmux", "-S", this.socket, ...args])
  }

  /** Starts Claude Code, answers the folder trust question, and waits for an empty prompt. */
  async start(): Promise<void> {
    const { root, modelUrl, pluginDirectories } = this.options
    const tmp = join(root, "tmp")
    await mkdir(tmp, { recursive: true })
    const env: Record<string, string> = { [MODEL_URL_KEY]: modelUrl }
    if (pluginDirectories !== undefined) {
      env[PLUGIN_DIRECTORIES_KEY] = pluginDirectories.join(":")
    }
    const settings = join(tmp, `${this.options.tag}-settings.json`)
    await writeFile(settings, JSON.stringify({ env }))
    const command = `TMPDIR=${tmp} ${MODEL_URL_KEY}=${modelUrl} claude --debug-file ${this.debugLog} --settings ${settings}; sleep 3000`
    this.tmux(
      "new-session",
      "-d",
      "-s",
      SESSION,
      "-x",
      String(WIDTH),
      "-y",
      String(HEIGHT),
      "-c",
      this.repo,
      command,
    )
    const ready = await pollUntil(READY_TIMEOUT_MS, () => {
      const screen = this.screen()
      if (screen.includes(TRUST_QUESTION)) {
        this.tmux("send-keys", "-t", SESSION, "Enter")
      }
      return PROMPT_LINE.test(screen)
    })
    if (!ready) {
      throw new Error(`no prompt within ${READY_TIMEOUT_MS / MS_PER_SECOND}s:\n${this.screen()}`)
    }
    await Bun.sleep(SETTLE_MS)
  }

  /** The pane as text. */
  screen(): string {
    return this.tmux("capture-pane", "-p", "-t", SESSION).replaceAll(NO_BREAK_SPACE, " ")
  }

  /** Saves the pane under the run's frames. */
  async frame(name: string): Promise<void> {
    const path = join(this.options.root, "frames", this.options.tag, `${name}.txt`)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, this.screen())
  }

  /** Whether the main prompt is on screen and empty, the only state a typed command may land in. */
  atEmptyPrompt(): boolean {
    return PROMPT_LINE.test(this.screen())
  }

  /** Types a slash command into the checked, empty main prompt. */
  async command(text: string): Promise<void> {
    if (!this.atEmptyPrompt()) {
      throw new Error(`the prompt is not empty, so nothing was typed:\n${this.screen()}`)
    }
    this.tmux("send-keys", "-t", SESSION, "-l", text)
    await Bun.sleep(SETTLE_MS)
    this.tmux("send-keys", "-t", SESSION, "Enter")
  }

  /** One named key, sent by a caller that has just read the screen. */
  key(name: string): void {
    this.tmux("send-keys", "-t", SESSION, name)
  }

  /** Clicks a screen cell, one-based. */
  click(column: number, row: number): void {
    const press = `\u001b[<0;${column};${row}M\u001b[<0;${column};${row}m`
    this.tmux("send-keys", "-t", SESSION, "-l", press)
  }

  /** The run's state file, which a landed run removes with its checkout. */
  statePath(): string {
    return join(this.repo, ".makina", "factory", PLAN_SLUG, "state.json")
  }

  /** The run's phase now: `none` before it starts. */
  async phase(): Promise<string> {
    const path = this.statePath()
    if (!existsSync(path)) {
      return "none"
    }
    try {
      return String(((await Bun.file(path).json()) as { phase?: unknown }).phase)
    } catch {
      return "none"
    }
  }

  /** The base branch's newest subject. */
  landedSubject(): string {
    return run(["git", "log", "-1", "--format=%s", "develop"], this.repo).trim()
  }

  /** Ends the tmux server, and the Claude Code in it, at once. */
  async kill(): Promise<void> {
    this.tmux("kill-server")
    await Bun.sleep(SETTLE_MS)
  }

  /** Ends Claude Code and the private tmux server. */
  async stop(): Promise<void> {
    if (this.atEmptyPrompt()) {
      await this.command("/exit")
      await Bun.sleep(EXIT_SETTLE_MS)
    }
    this.tmux("kill-server")
  }
}

export { LiveSession, PLAN_SLUG, pollUntil, rebuildFixture, run }
