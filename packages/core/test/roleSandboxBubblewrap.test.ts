import { expect, test } from "bun:test"
import { BASH_PROGRAM } from "../src/execution.ts"
import {
  bubblewrapCheckoutOnlyCommand,
  bubblewrapConfinedCommand,
} from "../src/roleSandboxBubblewrap.ts"

const CHECKOUT = "/repo/.makina/checkout"
/** A linked role: its checkout and its own Git directory are writable, the shared one is not. */
const CONFINEMENT = {
  checkout: CHECKOUT,
  repository: "/repo",
  gitDirectory: "/repo/.git/wt",
  commonDirectory: "/repo/.git",
}
const COMMAND = "true"

/** The quoted bubblewrap words binding `path` onto itself, writable. */
function bind(path: string): string {
  return `'--bind' '${path}' '${path}'`
}

/** The quoted bubblewrap words binding `path` onto itself, read-only. */
function readOnly(path: string): string {
  return `'--ro-bind' '${path}' '${path}'`
}

test("a directory inside a writable tree, above a read-only path or a mask, is bound onto itself after the tree and before the path", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: ["/build"],
    held: ["/build/tool/bin"],
    masks: [{ path: "/build/state/deep/inner", kind: "directory" }],
  })
  expect(command).toContain(
    [
      bind("/build"),
      bind("/build/state"),
      bind("/build/state/deep"),
      bind("/build/tool"),
      readOnly("/build/tool/bin"),
      "'--tmpfs' '/build/state/deep/inner'",
    ].join(" "),
  )
})

test("a protected path directly inside a writable tree, or outside every writable tree, pins nothing", () => {
  const scope = {
    writable: ["/build"],
    held: ["/build/bin"],
    masks: [{ path: "/state/role/token", kind: "file" as const }],
  }
  const expected = [
    bind(CHECKOUT),
    readOnly("/repo/.git"),
    bind("/repo/.git/wt"),
    bind("/build"),
    readOnly("/build/bin"),
    "'--ro-bind' '/dev/null' '/state/role/token'",
  ].join(" ")
  expect(bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, scope)).toContain(
    `'--ro-bind' '/repo' '/repo' ${expected} --die-with-parent`,
  )
  expect(
    bubblewrapCheckoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
      ...scope,
      hidden: ["/home"],
    }),
  ).toContain(`'--tmpfs' '/home' ${expected} --die-with-parent`)
})

test("the directories above a mask inside the checkout are pinned right after the checkout's bind, on either view", () => {
  const masks = [{ path: `${CHECKOUT}/a/b/secret`, kind: "file" as const }]
  const pinned = [
    bind(CHECKOUT),
    bind(`${CHECKOUT}/a`),
    bind(`${CHECKOUT}/a/b`),
    readOnly("/repo/.git"),
  ]
  const expected = pinned.join(" ")
  expect(
    bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { writable: [], masks }),
  ).toContain(expected)
  expect(
    bubblewrapCheckoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
      writable: [],
      masks,
      hidden: ["/home"],
    }),
  ).toContain(expected)
})

test("a pin follows the last writable bind that holds it, since a later bind of a tree covers the mounts inside it", () => {
  const nested = `${CHECKOUT}/deep/build`
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: [nested],
    held: [`${nested}/x/bin`],
  })
  // The directory above the nested tree is pinned inside the checkout, the one inside it after its own bind.
  expect(command).toContain(
    `${bind(CHECKOUT)} ${bind(`${CHECKOUT}/deep`)} ${readOnly("/repo/.git")}`,
  )
  expect(command).toContain(`${bind(nested)} ${bind(`${nested}/x`)} ${readOnly(`${nested}/x/bin`)}`)
})

test("a writable tree or a protected path that is itself above another protected path is not bound a second time", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: ["/build"],
    held: ["/build/tool", "/build/tool/bin"],
  })
  expect(command).toContain(
    `${bind("/build")} ${readOnly("/build/tool")} ${readOnly("/build/tool/bin")} --die-with-parent`,
  )
})
