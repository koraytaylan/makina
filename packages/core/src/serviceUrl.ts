/** Whether a service URL may carry a credential: https, or plain http only to a loopback host. Pure. */

/** Hosts that never leave the machine, so plain http to them carries no credential over a network. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"])

/** Why `url` may not carry a credential, or undefined when it may. */
function urlInsecurity(url: string): string | undefined {
  const parsed = URL.parse(url)
  if (parsed === null) {
    return "is not a valid URL"
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "carries a user name or password"
  }
  if (parsed.protocol === "https:") {
    return undefined
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return undefined
  }
  return "is not https (only 127.0.0.1, localhost or [::1] may use http), so a token would cross a network in clear text"
}

export { urlInsecurity }
