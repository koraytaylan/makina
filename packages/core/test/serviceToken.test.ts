import { expect, test } from "bun:test"
import { basicAuthorization, bearerAuthorization, serviceToken } from "../src/serviceToken.ts"
import { withEnv } from "./env.ts"

const VARIABLE = "MAKINA_TEST_SERVICE_TOKEN"

test("serviceToken reads the named variable, trimmed of surrounding whitespace", () => {
  expect(serviceToken(VARIABLE, "github.token_env", { [VARIABLE]: "  test-token\n" })).toBe(
    "test-token",
  )
})

test("serviceToken reads the host environment by default", async () => {
  const token = await withEnv({ [VARIABLE]: "test-token" }, () =>
    Promise.resolve(serviceToken(VARIABLE, "github.token_env")),
  )
  expect(token).toBe("test-token")
})

test.each([
  ["unset", {}],
  ["empty", { [VARIABLE]: "" }],
  ["blank", { [VARIABLE]: " \t " }],
])(
  "serviceToken refuses a variable that is %s, naming the variable and its setting",
  (_name, environment) => {
    expect(() => serviceToken(VARIABLE, "github.token_env", environment)).toThrow(
      `refused: the environment variable ${VARIABLE}, which github.token_env names, is not set; export it in the shell that starts the host, then try again`,
    )
  },
)

test.each([
  ["a line break", "test-token\nsecond-line"],
  ["a carriage return", "test-token\rmore"],
  ["another control character", "test-token\u0000more"],
])("serviceToken refuses a value holding %s without quoting it", (_name, value) => {
  let thrown: unknown
  try {
    serviceToken(VARIABLE, "jira.token_env", { [VARIABLE]: value })
  } catch (error) {
    thrown = error
  }
  const { message } = thrown as Error
  expect(message).toBe(
    `refused: the environment variable ${VARIABLE}, which jira.token_env names, holds a line break or another control character; set it to the token alone, then try again`,
  )
  expect(message).not.toContain("test-token")
})

test("bearerAuthorization and basicAuthorization build the Authorization values", () => {
  expect(bearerAuthorization("test-token")).toBe("Bearer test-token")
  expect(basicAuthorization("person@example.test", "test-token")).toBe(
    `Basic ${btoa("person@example.test:test-token")}`,
  )
})
