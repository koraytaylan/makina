import { expect, test } from "bun:test"
import { release } from "node:os"
import process from "node:process"
import { hasLinuxKernel, hostPlatform, hostPlatformOf } from "../src/hostPlatform.ts"

test("a Linux kernel is told from a WSL one by its release, in either case", () => {
  expect(hostPlatformOf("linux", "6.8.0-49-generic")).toBe("linux")
  expect(hostPlatformOf("linux", "5.15.167.4-microsoft-standard-WSL2")).toBe("wsl")
  expect(hostPlatformOf("linux", "4.4.0-19041-Microsoft")).toBe("wsl")
})

test("macOS and Windows are named whatever their release says, and any other system is other", () => {
  expect(hostPlatformOf("darwin", "25.2.0")).toBe("macos")
  expect(hostPlatformOf("darwin", "microsoft")).toBe("macos")
  expect(hostPlatformOf("win32", "10.0.26100")).toBe("windows")
  expect(hostPlatformOf("freebsd", "14.1-RELEASE")).toBe("other")
})

test("only Linux and WSL have a Linux kernel", () => {
  expect(hasLinuxKernel("linux")).toBe(true)
  expect(hasLinuxKernel("wsl")).toBe(true)
  expect(hasLinuxKernel("macos")).toBe(false)
  expect(hasLinuxKernel("windows")).toBe(false)
  expect(hasLinuxKernel("other")).toBe(false)
})

test("this process's platform is the one its runtime and kernel release name", () => {
  expect(hostPlatform()).toBe(hostPlatformOf(process.platform, release()))
})
