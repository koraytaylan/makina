import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { PATH_KEY } from "../src/externalKeys.ts"
import type { HostPlatform } from "../src/hostPlatform.ts"
import {
  type KeychainPorts,
  keychainAccount,
  keychainToken,
  removeKeychainToken,
  storeKeychainToken,
} from "../src/keychainToken.ts"
import { type ProgramOptions, type ProgramRun, runProgram } from "../src/runProgram.ts"
import { scratchDirectories } from "./execution.ts"
import { rejectionOf } from "./httpServer.ts"
import { programStub } from "./programStub.ts"

const scratch = scratchDirectories("makina-keychain-")
const ACCOUNT = keychainAccount("github", "GitHub.com")
const SECURITY = "/usr/bin/security"
const TOKEN = "ghp_exampleTokenValue"
const NO_PATH = { [PATH_KEY]: "" }
const LEAKED_VARIABLE = "MAKINA_TEST_LEAK"
/** The status `security` gives for an item that is not there, and one for a keychain that is locked. */
const NOT_FOUND = 44
const LOCKED = 51
const FAILED = 1

/** One call a fake keychain program was run with. */
interface Call {
  readonly executable: string
  readonly args: readonly string[]
  readonly options: ProgramOptions
}

function exited(code: number, stdout = "", stderr = ""): ProgramRun {
  return { ended: "exited", code, stdout, stderr }
}

/** Ports whose program answers each run from `answer`, recording every call. */
function ports(
  platform: HostPlatform,
  answer: (call: Call) => ProgramRun,
): { ports: KeychainPorts; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    ports: {
      platform: () => platform,
      loginPath: () => Promise.resolve(""),
      run: (executable, args, options) => {
        const call = { executable, args, options }
        calls.push(call)
        return Promise.resolve(answer(call))
      },
    },
  }
}

async function refusalOf(work: Promise<unknown>): Promise<string> {
  return ((await rejectionOf(work, "keychain")) as Error).message
}

test("an account names the service and the host, folded to lower case", () => {
  expect(ACCOUNT).toBe("github:github.com")
})

test("macOS: the token is read with security find-generic-password, trimmed", async () => {
  const { ports: fake, calls } = ports("macos", () => exited(0, `${TOKEN}\n`))
  expect(await keychainToken(ACCOUNT, NO_PATH, fake)).toBe(TOKEN)
  expect(calls.map(({ executable, args }) => [executable, ...args])).toEqual([
    [SECURITY, "find-generic-password", "-s", "makina", "-a", ACCOUNT, "-w"],
  ])
})

test("macOS: an item that is not there is refused naming the login command, any other failure by its status", async () => {
  const missing = ports("macos", () =>
    exited(NOT_FOUND, "", "SecKeychainSearchCopyNext: not found"),
  )
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, missing.ports))).toBe(
    "refused: the macOS keychain holds no token for github:github.com; run makina auth login github --host github.com in a terminal, then try again",
  )
  const locked = ports("macos", () => exited(LOCKED))
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, locked.ports))).toBe(
    `refused: the macOS keychain could not be read for github:github.com (exit ${LOCKED})`,
  )
})

test("an empty answer or one with a control character is refused without quoting it", async () => {
  const empty = ports("macos", () => exited(0, "\n"))
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, empty.ports))).toContain(
    "holds something that is not a token",
  )
  const broken = ports("macos", () => exited(0, `${TOKEN}\nsecond`))
  const message = await refusalOf(keychainToken(ACCOUNT, NO_PATH, broken.ports))
  expect(message).toContain("holds something that is not a token")
  expect(message).not.toContain(TOKEN)
})

test("a keychain program that gives no answer is refused with why", async () => {
  const failed = ports("macos", () => ({
    ended: "failed",
    reason: "security gave no answer within 10000 ms",
  }))
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, failed.ports))).toBe(
    "refused: the macOS keychain gave no answer: security gave no answer within 10000 ms",
  )
})

test("macOS: the token goes to security -i on its input, quoted, and never on a command line, then is read back", async () => {
  const hard = 'a"b\\c d'
  const { ports: fake, calls } = ports("macos", (call) => {
    if (call.args[0] === "-i") {
      return exited(0)
    }
    return exited(0, hard)
  })
  await storeKeychainToken(ACCOUNT, hard, NO_PATH, fake)
  const [store, readBack] = calls
  expect(store?.args).toEqual(["-i"])
  expect(store?.options.input).toBe(
    'add-generic-password -U -s "makina" -a "github:github.com" -w "a\\"b\\\\c d"\n',
  )
  expect(calls.flatMap((call) => call.args).join(" ")).not.toContain(hard)
  expect(readBack?.args[0]).toBe("find-generic-password")
})

test("a token that reads back differently, or a store the keychain refuses, is refused and quotes nothing", async () => {
  const different = ports("macos", (call) => {
    if (call.args[0] === "-i") {
      return exited(0)
    }
    return exited(0, "other")
  })
  expect(await refusalOf(storeKeychainToken(ACCOUNT, TOKEN, NO_PATH, different.ports))).toBe(
    "refused: the macOS keychain did not keep the token stored for github:github.com",
  )
  const refused = ports("macos", () => exited(FAILED))
  const message = await refusalOf(storeKeychainToken(ACCOUNT, TOKEN, NO_PATH, refused.ports))
  expect(message).toBe(
    `refused: the macOS keychain refused to store the token for github:github.com (exit ${FAILED})`,
  )
  expect(message).not.toContain(TOKEN)
})

test("an empty token or one with a line break is refused before any program runs", async () => {
  const { ports: fake, calls } = ports("macos", () => exited(0))
  const refusal = "refused: the token is empty or holds a line break or another control character"
  expect(await refusalOf(storeKeychainToken(ACCOUNT, "", NO_PATH, fake))).toBe(refusal)
  expect(await refusalOf(storeKeychainToken(ACCOUNT, "first\nsecond", NO_PATH, fake))).toBe(refusal)
  expect(calls).toEqual([])
})

test("macOS: a token is removed with security delete-generic-password, and none stored is no failure", async () => {
  const present = ports("macos", () => exited(0, TOKEN))
  expect(await removeKeychainToken(ACCOUNT, NO_PATH, present.ports)).toBe(true)
  expect(present.calls.at(-1)?.args[0]).toBe("delete-generic-password")
  const missing = ports("macos", () => exited(NOT_FOUND))
  expect(await removeKeychainToken(ACCOUNT, NO_PATH, missing.ports)).toBe(false)
  expect(missing.calls).toHaveLength(1)
  const stuck = ports("macos", (call) => {
    if (call.args[0] === "delete-generic-password") {
      return exited(FAILED)
    }
    return exited(0, TOKEN)
  })
  expect(await refusalOf(removeKeychainToken(ACCOUNT, NO_PATH, stuck.ports))).toBe(
    `refused: the macOS keychain refused to remove the token for github:github.com (exit ${FAILED})`,
  )
})

test("Linux: the token is stored, read and removed with secret-tool, the token on its input alone", async () => {
  const directory = await programStub("secret-tool", "exit 0")
  const environment = { [PATH_KEY]: directory }
  const tool = join(directory, "secret-tool")
  let stored = ""
  const { ports: fake, calls } = ports("linux", (call) => {
    if (call.args[0] === "store") {
      stored = call.options.input ?? ""
    }
    if (call.args[0] === "lookup") {
      return exited(0, stored)
    }
    return exited(0)
  })
  await storeKeychainToken(ACCOUNT, TOKEN, environment, fake)
  expect(await keychainToken(ACCOUNT, environment, fake)).toBe(TOKEN)
  expect(await removeKeychainToken(ACCOUNT, environment, fake)).toBe(true)
  const lookup = [tool, "lookup", "service", "makina", "account", ACCOUNT]
  expect(calls.map(({ executable, args }) => [executable, ...args])).toEqual([
    [tool, "store", "--label", `makina ${ACCOUNT}`, "service", "makina", "account", ACCOUNT],
    lookup,
    lookup,
    lookup,
    [tool, "clear", "service", "makina", "account", ACCOUNT],
  ])
  expect(calls[0]?.options.input).toBe(TOKEN)
  expect(calls.flatMap((call) => call.args).join(" ")).not.toContain(TOKEN)
})

test("Linux: secret-tool answering 1 with nothing said is no item, with a message is a failure", async () => {
  const directory = await programStub("secret-tool", "exit 0")
  const environment = { [PATH_KEY]: directory }
  const none = ports("linux", () => exited(FAILED))
  expect(await refusalOf(keychainToken(ACCOUNT, environment, none.ports))).toContain(
    "the system keyring holds no token for github:github.com",
  )
  const broken = ports("linux", () => exited(FAILED, "", "Cannot autolaunch D-Bus"))
  expect(await refusalOf(keychainToken(ACCOUNT, environment, broken.ports))).toBe(
    `refused: the system keyring could not be read for github:github.com (exit ${FAILED}: Cannot autolaunch D-Bus)`,
  )
})

test("without secret-tool on Linux, or on a system with no keychain, the keychain is refused", async () => {
  const linux = ports("linux", () => exited(0))
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, linux.ports))).toContain(
    "secret-tool (libsecret), which is not on the PATH the host starts with",
  )
  const windows = ports("windows", () => exited(0))
  expect(await refusalOf(keychainToken(ACCOUNT, NO_PATH, windows.ports))).toBe(
    "refused: the keychain is kept on macOS and on Linux only; give the token in an environment variable instead",
  )
  expect([...linux.calls, ...windows.calls]).toEqual([])
})

test("a real program receives the token on its standard input and none of the host's other variables", async () => {
  const directory = await scratch()
  const file = join(directory, "stored")
  const leak = join(directory, "leak")
  const stub = await programStub(
    "secret-tool",
    `case "$1" in store) /bin/cat > '${file}'; echo "leak=\${${LEAKED_VARIABLE}}" > '${leak}';; lookup) /bin/cat '${file}' || exit 1;; esac`,
  )
  const environment = { [PATH_KEY]: stub, [LEAKED_VARIABLE]: "secret" }
  const real: KeychainPorts = {
    platform: () => "linux",
    loginPath: () => Promise.resolve(""),
    run: runProgram,
  }
  await storeKeychainToken(ACCOUNT, TOKEN, environment, real)
  expect(await keychainToken(ACCOUNT, environment, real)).toBe(TOKEN)
  expect(await readFile(leak, "utf8")).toBe("leak=\n")
})

test("storeKeychainToken redacts both raw and security-quoted tokens from stderr, and removeKeychainToken fails fast on read errors", async () => {
  const hard = 'a"b\\c'
  const storeFails = ports("macos", () => exited(FAILED, "", `failed on ${hard} and "a\\"b\\\\c"`))
  const storeMessage = await refusalOf(storeKeychainToken(ACCOUNT, hard, NO_PATH, storeFails.ports))
  expect(storeMessage).not.toContain(hard)
  expect(storeMessage).not.toContain('a\\"b\\\\c')
  expect(storeMessage).toContain("[redacted]")

  const readFails = ports("macos", () => exited(FAILED, "", "User interaction is not allowed."))
  const removeMessage = await refusalOf(removeKeychainToken(ACCOUNT, NO_PATH, readFails.ports))
  expect(removeMessage).toContain(
    `refused: the macOS keychain could not be read for ${ACCOUNT} (exit ${FAILED}: User interaction is not allowed.)`,
  )
  expect(readFails.calls).toHaveLength(1)
})
