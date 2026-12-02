/**
 * The command that starts a program as the leader of a new session and process group, which is how a test
 * makes a descendant that escapes its parent's group: the `setsid` program on Linux, and a Perl call of
 * `setsid(2)` on macOS, where no such program ships.
 */
import { hasLinuxKernel, hostPlatform } from "../src/hostPlatform.ts"

/** Whether this system ships the `setsid` program. */
const HAS_SETSID_PROGRAM = hasLinuxKernel(hostPlatform())

/** The Perl program that makes itself a session leader, then runs its arguments in its place. */
const PERL_SETSID = "POSIX::setsid() or die $!; exec @ARGV or die $!"

/** The words that run the words after them as the leader of a new session and process group. */
function setsidWords(): readonly string[] {
  if (HAS_SETSID_PROGRAM) {
    return ["setsid"]
  }
  return ["/usr/bin/perl", "-MPOSIX", "-e", PERL_SETSID, "--"]
}

/** {@link setsidWords} as a shell command prefix. */
function setsidCommand(): string {
  if (HAS_SETSID_PROGRAM) {
    return "setsid"
  }
  return `/usr/bin/perl -MPOSIX -e '${PERL_SETSID}' --`
}

export { setsidCommand, setsidWords }
