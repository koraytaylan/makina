import { expect, test } from "bun:test"
import { keychainHost } from "../src/serviceCredential.ts"

test("a GitHub keychain item is filed under the host its API address serves, any other under its address's host", () => {
  expect(keychainHost("github", "https://api.github.com")).toBe("github.com")
  expect(keychainHost("github", "https://api.acme.ghe.com")).toBe("acme.ghe.com")
  expect(keychainHost("github", "https://ghe.example.com/api/v3")).toBe("ghe.example.com")
  expect(keychainHost("github", "https://api.corp.example/api/v3")).toBe("api.corp.example")
  expect(keychainHost("gitlab", "https://gitlab.example.com:8443/api/v4")).toBe(
    "gitlab.example.com:8443",
  )
  expect(keychainHost("jira", "https://api.example.atlassian.net")).toBe(
    "api.example.atlassian.net",
  )
  expect(keychainHost("azure", "https://dev.azure.com/acme")).toBe("dev.azure.com")
})
