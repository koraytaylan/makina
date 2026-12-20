/** Checkout executables are independent proof inputs, even outside a gate's declared globs. */
import { constants } from "node:fs"
import { access, lstat, realpath } from "node:fs/promises"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { PATH_KEY } from "./externalKeys.ts"
import { readBoundedStateBytes } from "./fsBoundedRead.ts"
import { statSignature } from "./fsPath.ts"
import { checkedInput } from "./proofInputs.ts"
import { mapSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import { TOOLCHAIN_NAME } from "./toolchainCommands.ts"
import { programIdentities } from "./toolchains.ts"

const MAX_PROOF_SCRIPT_BYTES = 1_048_576
/** Only a literal interpreter or env with one bare name has an unambiguous lookup. */
const SHEBANG = /^#![ \t]*(?<path>\/[\w./+-]+)(?:[ \t]+(?<name>[\w.+-]+))?[ \t]*\n/u
const MAX_SHEBANG_BYTES = 127

function interpreters(bytes: Buffer): string[] {
  const words = SHEBANG.exec(bytes.toString("utf8", 0, MAX_SHEBANG_BYTES))?.groups
  if (!words) {
    return []
  }
  const { path, name } = words
  if (path === "/usr/bin/env" && name && TOOLCHAIN_NAME.test(name)) {
    return [path, name]
  }
  if (name || path.endsWith("/env")) {
    return []
  }
  return [path]
}

/** Script bytes and identity count even for ignored files or a gate that declares other inputs. */
async function checkoutScript(directory: string, path: string) {
  const root = resolve(directory)
  const checkout = { root, canonical: await realpath(root), parents: new Map() }
  const info = await checkedInput(path, checkout, true)
  if (!info?.isFile()) {
    return
  }
  const file = join(root, path)
  await access(file, constants.X_OK)
  const stat = await lstat(file, { bigint: true })
  const bytes = await readBoundedStateBytes(file, MAX_PROOF_SCRIPT_BYTES)
  if (!bytes || statSignature(stat) !== statSignature(await lstat(file, { bigint: true }))) {
    return
  }
  return { identity: [path, file, String(stat.mode), statSignature(stat), sha256Hex(bytes)], bytes }
}

async function scriptPrograms(
  directory: string,
  scripts: string[],
  env: Readonly<Record<string, string | undefined>>,
) {
  const programs: string[][] = []
  const reasons = await mapSequentially(new Set(scripts), async (path) => {
    try {
      const script = await checkoutScript(directory, path)
      if (!script) {
        return "checkout executable is missing or unstable"
      }
      programs.push(script.identity)
      const tools = interpreters(script.bytes)
      if (
        tools.length === 0 ||
        (tools.some((tool) => !isAbsolute(tool)) &&
          !env[PATH_KEY]?.split(delimiter).every(isAbsolute))
      ) {
        return "unsupported checkout script interpreter or search path"
      }
      const identities = await programIdentities(tools, directory, env)
      programs.push(...identities)
      if (identities.some((identity) => !identity[1])) {
        return "unresolved checkout script interpreter"
      }
    } catch {
      return "checkout executable or interpreter could not be verified"
    }
  })
  return { programs, bypass: reasons.find(Boolean) }
}

export { MAX_PROOF_SCRIPT_BYTES, scriptPrograms }
