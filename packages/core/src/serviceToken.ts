/** A service's token, read from the environment variable its setting names, and the headers that carry it. */
import { Buffer } from "node:buffer"
import { asRefusal } from "./errorMessage.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"

/** A control character, a line break among them, which would corrupt a request header. */
const CONTROL_CHARACTER = /\p{Cc}/u

/** Whether `token` holds a control character, a line break among them, which a token never does. */
export function holdsControlCharacter(token: string): boolean {
  return CONTROL_CHARACTER.test(token)
}

/**
 * The value of the environment variable `variable`, which the setting `setting` names, trimmed of
 * surrounding whitespace. Refused when it is unset or empty, or holds a line break or other control
 * character; the value itself never appears in a message.
 */
export function serviceToken(
  variable: string,
  setting: string,
  environment: HostEnvironment = hostEnvironment(),
): string {
  const token = environment[variable]?.trim() ?? ""
  const named = `the environment variable ${variable}, which ${setting} names,`
  if (token === "") {
    throw new Error(
      asRefusal(`${named} is not set; export it in the shell that starts the host, then try again`),
    )
  }
  if (holdsControlCharacter(token)) {
    throw new Error(
      asRefusal(
        `${named} holds a line break or another control character; set it to the token alone, then try again`,
      ),
    )
  }
  return token
}

/** The `Authorization` value of a bearer token: `Bearer <token>`. */
export function bearerAuthorization(token: string): string {
  return `Bearer ${token}`
}

/** The `Authorization` value of HTTP basic authentication: `Basic <base64(user:token)>`. */
export function basicAuthorization(user: string, token: string): string {
  return `Basic ${Buffer.from(`${user}:${token}`, "utf8").toString("base64")}`
}
