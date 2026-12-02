#!/usr/bin/env bun
/**
 * Packs the publishable `makina` package from this checkout's committed `HEAD` into a directory outside the checkout
 * (see releasePack.ts). It never publishes: it reports what `npm pack` and `npm publish` would be run there.
 *
 * Usage:
 *   bun scripts/pack-release.ts <directory>
 */
import { resolve } from "node:path"
import process from "node:process"
import { packRelease } from "./releasePack.ts"

if (import.meta.main) {
  const [target] = process.argv.slice(2)
  if (target === undefined) {
    process.stderr.write("usage: bun scripts/pack-release.ts <directory outside the checkout>\n")
    process.exitCode = 1
  } else {
    const lines = await packRelease(resolve(import.meta.dir, ".."), resolve(target))
    process.stdout.write(lines.map((line) => `${line}\n`).join(""))
  }
}
