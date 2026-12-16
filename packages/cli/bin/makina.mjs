#!/usr/bin/env node
/**
 * makina's launcher, which plain Node runs as well as Bun: it finds `bun` on `PATH`, refuses when it is missing or
 * older than the version the command line's manifest names in `engines.bun`, and otherwise runs the command line
 * (`src/main.ts`) with Bun, passing the arguments, the terminal and the exit status through.
 */
import { spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import process from "node:process"
import { fileURLToPath } from "node:url"

/** Where Bun is described and installed. */
const BUN_SITE = "https://bun.sh"
/** The status the launcher exits with when it cannot run the command line. */
const FAILURE_EXIT_CODE = 1
/** How the manifest states the oldest Bun: `>=` and a version. */
const MINIMUM_RANGE = /^>=\s*(?<version>\d+(?:\.\d+)*)$/u
/** Signals a person or a supervisor sends to stop makina, passed on to the command line. */
const FORWARDED_SIGNALS = ["SIGTERM", "SIGHUP"]
/** Commands that require the minimum Bun version from package.json; read-only inspection (doctor/help/version) runs on older Bun too. */
const BUN_GUARDED_COMMANDS = new Set(["install", "update", "uninstall", "auth"])

/** Writes `message` to standard error and exits with the failure status. */
function refuse(message) {
  process.stderr.write(`${message}\n`)
  process.exit(FAILURE_EXIT_CODE)
}

/** Whether the dotted version `version` is `minimum` or later, any pre-release tag aside. */
function versionAtLeast(version, oldest) {
  const have = version.split("-")[0].split(".").map(Number)
  const need = oldest.split(".").map(Number)
  const differing = need.findIndex((part, index) => (have[index] ?? 0) !== part)
  return differing === -1 || (have[differing] ?? 0) > need[differing]
}

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const minimum = MINIMUM_RANGE.exec(manifest.engines?.bun ?? "")?.groups?.version ?? "0"
const probe = spawnSync("bun", ["--version"], { encoding: "utf8" })
if (probe.error !== undefined || probe.status !== 0) {
  refuse(
    `makina runs on Bun ${minimum} or later, and no bun program is on PATH; install Bun from ${BUN_SITE}, then run makina again.`,
  )
}
const found = probe.stdout.trim()
const [, , command] = process.argv
if (command !== undefined && BUN_GUARDED_COMMANDS.has(command) && !versionAtLeast(found, minimum)) {
  refuse(
    `makina runs on Bun ${minimum} or later, and the bun on PATH is ${found}; upgrade it (bun upgrade, or see ${BUN_SITE}), then run makina again.`,
  )
}
const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url))
const child = spawn("bun", [entry, ...process.argv.slice(2)], { stdio: "inherit" })
// The terminal sends an interrupt to the command line itself; the launcher only waits for its status.
process.on("SIGINT", () => undefined)
for (const signal of FORWARDED_SIGNALS) {
  process.on(signal, () => child.kill(signal))
}
child.on("error", (error) => refuse(`makina could not start Bun: ${error.message}`))
child.on("exit", (code, signal) => {
  if (signal !== null) {
    // The launcher ends by the signal that ended the command line, as a shell would report it; its own handlers for
    // that signal would only pass it on to a command line that is gone, and the launcher would end with status 0.
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? FAILURE_EXIT_CODE)
})
