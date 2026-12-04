#!/usr/bin/env bun
/**
 * Builds the files of a GitHub release from this checkout's committed `HEAD` into a directory outside the checkout
 * (see releaseAssets.ts). It never publishes; the release workflow does.
 *
 * Usage:
 *   bun scripts/release-assets.ts <directory> tag <version tag>
 *   bun scripts/release-assets.ts <directory> develop <build number>
 */
import { resolve } from "node:path"
import process from "node:process"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { buildReleaseAssets, type ReleaseRequest } from "./releaseAssets.ts"

const USAGE =
  "usage: bun scripts/release-assets.ts <directory> tag <version tag> | develop <build>\n"

/** The release the words `kind` and `value` ask for, or undefined when they ask for none. */
function releaseRequest(kind: string | undefined, value: string): ReleaseRequest | undefined {
  if (kind === "tag") {
    return { kind, tag: value }
  }
  if (kind === "develop") {
    return { kind, build: value }
  }
  return undefined
}

if (import.meta.main) {
  const [target, kind, value = ""] = process.argv.slice(2)
  const request = releaseRequest(kind, value)
  if (target === undefined || request === undefined || value === "") {
    process.stderr.write(USAGE)
    process.exitCode = 1
  } else {
    try {
      const { tag } = await buildReleaseAssets(
        resolve(import.meta.dir, ".."),
        resolve(target),
        request,
      )
      process.stdout.write(`Built the assets of ${tag} in ${resolve(target)}.\n`)
    } catch (error) {
      process.stderr.write(`${errorMessage(error)}\n`)
      process.exitCode = 1
    }
  }
}
