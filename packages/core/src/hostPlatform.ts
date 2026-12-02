/**
 * The platform this process runs on, as makina tells platforms apart: where a role's shell is
 * sandboxed and a process is identified (Linux through bubblewrap and `/proc`, macOS through
 * Seatbelt and `ps`), and where makina does not run at all (Windows outside WSL).
 */
import { release } from "node:os"
import process from "node:process"

/**
 * `wsl` is Linux under the Windows Subsystem for Linux, which behaves as Linux except on a
 * Windows drive mounted into it. `other` is a system makina was never run on.
 */
type HostPlatform = "linux" | "wsl" | "macos" | "windows" | "other"

/** What the release of a WSL kernel names, in either case: `…-microsoft-standard-WSL2`, `…-Microsoft`. */
const WSL_RELEASE_MARK = "microsoft"

/** Each platform as a person reads it. */
const PLATFORM_NAMES: Readonly<Record<HostPlatform, string>> = {
  linux: "Linux",
  wsl: "Linux under WSL",
  macos: "macOS",
  windows: "Windows",
  other: "an unsupported system",
}

/**
 * The platform of a system whose runtime platform is `platform` (`process.platform`) and whose
 * kernel release is `kernelRelease` (`os.release()`).
 */
function hostPlatformOf(platform: string, kernelRelease: string): HostPlatform {
  if (platform === "linux") {
    if (kernelRelease.toLowerCase().includes(WSL_RELEASE_MARK)) {
      return "wsl"
    }
    return "linux"
  }
  if (platform === "darwin") {
    return "macos"
  }
  if (platform === "win32") {
    return "windows"
  }
  return "other"
}

/** The platform this process runs on. */
function hostPlatform(): HostPlatform {
  return hostPlatformOf(process.platform, release())
}

/** Whether `platform` has a Linux kernel, native or under WSL: `/proc` and bubblewrap exist there. */
function hasLinuxKernel(platform: HostPlatform): boolean {
  return platform === "linux" || platform === "wsl"
}

export type { HostPlatform }
export { hasLinuxKernel, hostPlatform, hostPlatformOf, PLATFORM_NAMES }
