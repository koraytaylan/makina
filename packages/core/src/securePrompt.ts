/**
 * Asks a person for a secret in a prompt of the operating system, outside the host's chat and its
 * dialogs: neither OpenCode's nor Claude Code's dialog hides what is typed, and what they take may be
 * shown, kept in a transcript or sent on. macOS shows its own dialog with a hidden answer (`osascript`);
 * a Linux desktop shows `zenity` or `kdialog`'s password entry when a display is there. Where none can
 * be shown (a remote shell, a system with no such prompt), as when the person declines, there is no
 * answer, and the caller falls back to `makina auth login` alike. The answer is held in memory by the caller and never printed or logged here.
 */

import {
  DISPLAY_KEY,
  SSH_CLIENT_KEY,
  SSH_CONNECTION_KEY,
  SSH_TTY_KEY,
  WAYLAND_DISPLAY_KEY,
} from "./externalKeys.ts"
import type { HostEnvironment } from "./hostEnvironment.ts"
import { type HostPlatform, hasLinuxKernel, hostPlatform } from "./hostPlatform.ts"
import {
  DEFAULT_PROGRAM_PORTS,
  findHostProgram,
  interactiveProgramOptions,
  type ProgramPorts,
} from "./hostProgram.ts"

/** What a prompt says: its window title and its text, both fixed words that name no secret. */
interface SecretPrompt {
  readonly title: string
  readonly message: string
}

/** What the prompt is reached through; a test states its own. */
interface SecretPromptPorts extends ProgramPorts {
  readonly platform: () => HostPlatform
}

const DEFAULT_SECRET_PROMPT_PORTS: SecretPromptPorts = {
  ...DEFAULT_PROGRAM_PORTS,
  platform: hostPlatform,
}

/** macOS's script runner, by absolute path. */
const OSASCRIPT_PROGRAM = "/usr/bin/osascript"
const LINE_BREAK = /\r?\n/u

/** `text` as an AppleScript string literal. */
function appleScriptString(text: string): string {
  return `"${text.replaceAll(/["\\]/gu, (special) => `\\${special}`)}"`
}

/** The script of a dialog with a hidden answer, whose text is the answer. */
function appleScript({ title, message }: SecretPrompt): string {
  return `text returned of (display dialog ${appleScriptString(message)} default answer "" with hidden answer with title ${appleScriptString(title)} buttons {"Cancel", "Store"} default button "Store")`
}

/**
 * Runs `executable` with `args` as a prompt: the first line it answers with when it succeeds, else
 * undefined, whether the person declined or the prompt could not be shown.
 */
async function shown(
  executable: string,
  args: readonly string[],
  environment: HostEnvironment,
  ports: SecretPromptPorts,
): Promise<string | undefined> {
  const run = await ports.run(executable, args, interactiveProgramOptions(environment))
  if (run.ended === "failed" || run.code !== 0) {
    return undefined
  }
  const [secret = ""] = run.stdout.split(LINE_BREAK)
  return secret
}

/** Whether a Linux session has a display a dialog can open on. */
function hasDisplay(environment: HostEnvironment): boolean {
  return (environment[DISPLAY_KEY] ?? environment[WAYLAND_DISPLAY_KEY] ?? "") !== ""
}

/** The prompt of a Linux desktop: zenity's hidden entry, else kdialog's password dialog. */
async function linuxPrompt(
  prompt: SecretPrompt,
  environment: HostEnvironment,
  ports: SecretPromptPorts,
): Promise<string | undefined> {
  if (!hasDisplay(environment)) {
    return undefined
  }
  const zenity = await findHostProgram("zenity", environment, ports)
  if (zenity !== undefined) {
    return await shown(
      zenity,
      ["--entry", "--hide-text", "--title", prompt.title, "--text", prompt.message],
      environment,
      ports,
    )
  }
  const kdialog = await findHostProgram("kdialog", environment, ports)
  if (kdialog !== undefined) {
    return await shown(
      kdialog,
      ["--password", prompt.message, "--title", prompt.title],
      environment,
      ports,
    )
  }
  return undefined
}

/**
 * Asks for a secret in the system's own hidden-input prompt.
 * @returns The secret, or undefined when the person declined or no prompt could be shown.
 */
const SSH_ENVIRONMENT_KEYS = [SSH_CONNECTION_KEY, SSH_CLIENT_KEY, SSH_TTY_KEY] as const

function isSshSession(environment: HostEnvironment): boolean {
  return SSH_ENVIRONMENT_KEYS.some((key) => {
    const value = environment[key]
    return value !== undefined && value !== ""
  })
}

async function askSecret(
  prompt: SecretPrompt,
  environment: HostEnvironment,
  ports: SecretPromptPorts = DEFAULT_SECRET_PROMPT_PORTS,
): Promise<string | undefined> {
  const platform = ports.platform()
  if (platform === "macos") {
    if (isSshSession(environment)) {
      return undefined
    }
    return await shown(OSASCRIPT_PROGRAM, ["-e", appleScript(prompt)], environment, ports)
  }
  if (hasLinuxKernel(platform)) {
    return await linuxPrompt(prompt, environment, ports)
  }
  return undefined
}

export type { SecretPrompt, SecretPromptPorts }
export { askSecret }
