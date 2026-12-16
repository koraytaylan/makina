/**
 * The entry the launcher (`bin/makina.mjs`) runs with Bun. makina is installed from the folder this command line runs
 * from: an unpacked release is copied into a snapshot whose dependencies Bun installs, and a checkout is snapshotted
 * at its committed `HEAD`, as `bun run install` does.
 */
import process from "node:process"
import { createInterface } from "node:readline/promises"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { type CliContext, type CliOutcome, FAILURE_EXIT_CODE, runCommandLine } from "./cli.ts"
import { BUN_GUARDED_COMMANDS, readCliManifest, requireSupportedBun } from "./cliManifest.ts"
import { defaultPaths, PACKAGE_ROOT } from "./deploy.ts"
import { machineProbes } from "./doctor.ts"
import { findProgram } from "./hosts.ts"
import { releaseSnapshot } from "./localLauncher.ts"
import { isRelease, releaseSource } from "./releaseSource.ts"
import { readSecret } from "./secretInput.ts"
import { checkoutSource, type SnapshotSource } from "./snapshotSource.ts"
import { markedSnapshot } from "./snapshotStore.ts"

/** Asks `question` on the terminal and resolves to the line typed in answer. */
async function askOnTerminal(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await terminal.question(question)
  } finally {
    terminal.close()
  }
}

/** The snapshot source of the folder this command line runs from. */
async function packageSource(): Promise<SnapshotSource> {
  if (await isRelease(PACKAGE_ROOT)) {
    return releaseSource(PACKAGE_ROOT)
  }
  return checkoutSource(PACKAGE_ROOT)
}

/** This machine's context: its default install locations, its terminal and its programs. */
async function machineContext(command?: string): Promise<CliContext> {
  const manifest = await readCliManifest()
  if (command !== undefined && BUN_GUARDED_COMMANDS.has(command)) {
    requireSupportedBun(manifest.minimumBun)
  }
  return {
    get paths() {
      return defaultPaths()
    },
    source: await packageSource(),
    updateOutput: (text) => process.stdout.write(text),
    installedRelease: releaseSnapshot(PACKAGE_ROOT) && (await markedSnapshot(PACKAGE_ROOT)),
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: askOnTerminal,
    find: findProgram,
    manifest,
    probes: machineProbes(),
    auth: {
      secret: (prompt) => readSecret(prompt, process.stdin, process.stderr),
      environment: hostEnvironment(),
    },
  }
}

if (import.meta.main) {
  const words = process.argv.slice(2)
  const outcome = await machineContext(words[0]).then(
    (context) => runCommandLine(words, context),
    (error: unknown): CliOutcome => ({
      stdout: [],
      stderr: [errorMessage(error)],
      code: FAILURE_EXIT_CODE,
    }),
  )
  process.stdout.write(outcome.stdout.map((line) => `${line}\n`).join(""))
  process.stderr.write(outcome.stderr.map((line) => `${line}\n`).join(""))
  process.exitCode = outcome.code
}
