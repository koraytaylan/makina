#!/usr/bin/env bun
/**
 * The developer deploy of this checkout: pins both hosts to an immutable snapshot of its committed `HEAD`, or points
 * them back at the checkout. The deploy itself lives in the command line's package (`packages/cli/src/deploy.ts`),
 * which a published release also carries.
 *
 * Usage:
 *   bun run install                          the refresh below, as the workspace's `install` script
 *   bun scripts/plugin-snapshot.ts install   snapshot HEAD and point the entries at it
 *   bun scripts/plugin-snapshot.ts refresh   the same: snapshot HEAD and reload the plugin once
 *   bun scripts/plugin-snapshot.ts live      point the entries and the Claude Code settings back at the checkout
 *
 * A dependency install (`bun install`) runs the `install` script too, as a lifecycle step; started that way this
 * script changes nothing and says so in one line.
 */
import { resolve } from "node:path"
import process from "node:process"
import {
  DEPENDENCY_INSTALL_NOTE,
  defaultPaths,
  runCommand,
  startedByDependencyInstall,
} from "@makina/cli/deploy.ts"

/** The lines this run reports: the deploy's own, or the one note of a dependency install, which deploys nothing. */
function reportedLines(): Promise<string[]> {
  if (startedByDependencyInstall()) {
    return Promise.resolve([DEPENDENCY_INSTALL_NOTE])
  }
  return runCommand(defaultPaths(undefined, resolve(import.meta.dir, "..")), process.argv[2])
}

if (import.meta.main) {
  const lines = await reportedLines()
  process.stdout.write(lines.map((line) => `${line}\n`).join(""))
}
