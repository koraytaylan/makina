#!/usr/bin/env bun
/**
 * The developer deploy of this checkout: pins both hosts to an immutable snapshot of its committed `HEAD`, or points
 * them back at the checkout. The deploy itself lives in the command line's package (`packages/cli/src/deploy.ts`),
 * which a published release also carries.
 *
 * Usage:
 *   bun scripts/plugin-snapshot.ts install   snapshot HEAD and point the entries at it
 *   bun scripts/plugin-snapshot.ts refresh   the same: snapshot HEAD and reload the plugin once
 *   bun scripts/plugin-snapshot.ts live      point the entries and the Claude Code settings back at the checkout
 */
import { resolve } from "node:path"
import process from "node:process"
import { defaultPaths, runCommand } from "@makina/cli/deploy.ts"

if (import.meta.main) {
  const lines = await runCommand(
    defaultPaths(undefined, resolve(import.meta.dir, "..")),
    process.argv[2],
  )
  process.stdout.write(lines.map((line) => `${line}\n`).join(""))
}
