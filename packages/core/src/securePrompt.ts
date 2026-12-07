/**
 * Asks a person for a secret in a prompt of the operating system, outside the host's chat and its
 * dialogs: neither OpenCode's nor Claude Code's dialog hides what is typed, and what they take may be
 * shown, kept in a transcript or sent on. macOS shows its own dialog with a hidden answer (`osascript`);
 * a Linux desktop shows `zenity` or `kdialog`'s password entry when a display is there. Where none can
 * be shown (a remote shell, a system with no such prompt) the answer says so and the caller falls back
 * to `makina auth login`. The answer is held in memory by the caller and never printed or logged here.
 */

import { DISPLAY_KEY, WAYLAND_DISPLAY_KEY } from "./externalKeys.ts"
import type { HostEnvironment } from "./hostEnvironment.ts"
import { type HostPlatform, hasLinuxKernel, hostPlatform } from "./hostPlatform.ts"
import {
  DEFAULT_PROGRAM_PORTS,
  findHostProgram,
  interactiveProgramOptions,
  type ProgramPorts,
} from "./hostProgram.ts"

/** What a prompt came to: the secret, a person's refusal to give one, or no prompt to show. */
type SecretAnswer =
  | { readonly kind: "secret"; readonly secret: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "unavailable"; readonly reason: string }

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
/** The status `osascript` gives when the person presses Cancel, with `-128` on its standard error. */
const OSASCRIPT_CANCEL_MARK = "-128"
/** The status the Linux dialog programs give when the person cancels. */
const DIALOG_CANCELLED = 1
const LINE_BREAK = /\r?\n/u

/** `text` as an AppleScript string literal. */
function appleScriptString(text: string): string {
  return `"${text.replaceAll(/["\\]/gu, (special) => `\\${special}`)}"`
}

/** The script of a dialog with a hidden answer, whose text is the answer. */
function appleScript({ title, message }: SecretPrompt): string {
  return `text returned of (display dialog ${appleScriptString(message)} default answer "" with hidden answer with title ${appleScriptString(title)} buttons {"Cancel", "Store"} default button "Store")`
}

/** The answer of a program that exited: its first line, a cancellation, or why it gave none. */
function answerOf(run: {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}): SecretAnswer {
  if (run.code === 0) {
    const [secret = ""] = run.stdout.split(LINE_BREAK)
    return { kind: "secret", secret }
  }
  if (run.code === DIALOG_CANCELLED || run.stderr.includes(OSASCRIPT_CANCEL_MARK)) {
    return { kind: "cancelled" }
  }
  return { kind: "unavailable", reason: `the prompt ended with status ${run.code}` }
}

/** Runs `executable` with `args` as a prompt and reads its answer. */
async function shown(
  executable: string,
  args: readonly string[],
  environment: HostEnvironment,
  ports: SecretPromptPorts,
): Promise<SecretAnswer> {
  const run = await ports.run(executable, args, interactiveProgramOptions(environment))
  if (run.ended === "failed") {
    return { kind: "unavailable", reason: run.reason }
  }
  return answerOf(run)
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
): Promise<SecretAnswer> {
  if (!hasDisplay(environment)) {
    return { kind: "unavailable", reason: "this session has no display to show a prompt on" }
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
  return { kind: "unavailable", reason: "neither zenity nor kdialog is installed" }
}

/**
 * Asks for a secret in the system's own hidden-input prompt.
 * @returns The secret, `cancelled` when the person declined, or `unavailable` with why no prompt was shown.
 */
async function askSecret(
  prompt: SecretPrompt,
  environment: HostEnvironment,
  ports: SecretPromptPorts = DEFAULT_SECRET_PROMPT_PORTS,
): Promise<SecretAnswer> {
  const platform = ports.platform()
  if (platform === "macos") {
    return await shown(OSASCRIPT_PROGRAM, ["-e", appleScript(prompt)], environment, ports)
  }
  if (hasLinuxKernel(platform)) {
    return await linuxPrompt(prompt, environment, ports)
  }
  return { kind: "unavailable", reason: "this system has no prompt makina can show" }
}

export type { SecretAnswer, SecretPrompt, SecretPromptPorts }
export { askSecret, DEFAULT_SECRET_PROMPT_PORTS }
