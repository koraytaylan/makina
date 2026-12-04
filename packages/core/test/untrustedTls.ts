/**
 * A loopback HTTPS service whose certificate no authority signed, as a server a company hosts has
 * until its authority is trusted. The certificate is made here, self-signed, with a key that lives
 * only as long as the test, so the repository holds no key.
 *
 *   await withUntrustedService(async (url) => {
 *     await serviceRequest({ service: "Jira", method: "GET", url: url("/x"), headers: {} })
 *   })
 */
import { Buffer } from "node:buffer"
import { generateKeyPairSync, sign } from "node:crypto"

/** DER tags of the few types a certificate is built from. */
const INTEGER = 0x02
const BIT_STRING = 0x03
const OBJECT_IDENTIFIER = 0x06
const UTF8_STRING = 0x0c
const UTC_TIME = 0x17
const SEQUENCE = 0x30
const SET = 0x31

/** The longest length DER writes in one byte. */
const SHORT_LENGTH_MAX = 0x7f
/** The marker of a length written in the one or two bytes that follow. */
const ONE_LENGTH_BYTE = 0x81
const TWO_LENGTH_BYTES = 0x82
const BYTE = 0x1_00

/** The object identifiers of `ecdsa-with-SHA256` and of the `commonName` attribute. */
const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2"
const COMMON_NAME = "2.5.4.3"
/** An identifier's first two numbers share one byte: the first times this, plus the second. */
const FIRST_ARC_FACTOR = 40
/** Every later number is written in base 128, each byte but the last marked as continued. */
const BASE_128 = 0x80

/** A validity no test outlives: UTCTime ends in 2049. */
const NOT_BEFORE = "200101000000Z"
const NOT_AFTER = "491231235959Z"
/** The characters of one line of PEM. */
const PEM_LINE = /.{1,64}/gu

/** One DER value: its tag, its length and its contents. Contents past 65,535 bytes are not needed here. */
function der(tag: number, ...contents: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(contents)
  let length = [body.length]
  if (body.length > SHORT_LENGTH_MAX) {
    length = [ONE_LENGTH_BYTE, body.length]
  }
  if (body.length >= BYTE) {
    length = [TWO_LENGTH_BYTES, Math.floor(body.length / BYTE), body.length % BYTE]
  }
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}

/** `value` in base 128, most significant digit first, every digit but the last marked as continued. */
function base128(value: number): number[] {
  const digits = [value % BASE_128]
  for (let rest = Math.floor(value / BASE_128); rest > 0; rest = Math.floor(rest / BASE_128)) {
    digits.unshift((rest % BASE_128) + BASE_128)
  }
  return digits
}

/** The DER value of the object identifier `dotted` names, such as `2.5.4.3`. */
function objectIdentifier(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number)
  const bytes = [first * FIRST_ARC_FACTOR + second, ...rest.flatMap(base128)]
  return der(OBJECT_IDENTIFIER, Buffer.from(bytes))
}

/** A name of one attribute: `CN=<commonName>`. */
function name(commonName: string): Buffer {
  const attribute = der(
    SEQUENCE,
    objectIdentifier(COMMON_NAME),
    der(UTF8_STRING, Buffer.from(commonName, "utf8")),
  )
  return der(SEQUENCE, der(SET, attribute))
}

/** A self-signed version 1 certificate for `host`, and its key, both as PEM. */
function selfSigned(host: string): { readonly cert: string; readonly key: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const algorithm = der(SEQUENCE, objectIdentifier(ECDSA_WITH_SHA256))
  const validity = der(
    SEQUENCE,
    der(UTC_TIME, Buffer.from(NOT_BEFORE, "latin1")),
    der(UTC_TIME, Buffer.from(NOT_AFTER, "latin1")),
  )
  const subject = name(host)
  const body = der(
    SEQUENCE,
    der(INTEGER, Buffer.from([1])),
    algorithm,
    subject,
    validity,
    subject,
    publicKey.export({ type: "spki", format: "der" }),
  )
  const signature = der(BIT_STRING, Buffer.from([0]), sign("sha256", body, privateKey))
  const lines = der(SEQUENCE, body, algorithm, signature).toString("base64").match(PEM_LINE) ?? []
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  }
}

/**
 * Run `body` against an HTTPS service on `localhost` whose certificate is self-signed, and stop the
 * service afterwards. `url` is the address of a path on it; `served` counts the requests that got
 * past the handshake, which a client that checks certificates never makes.
 */
async function withUntrustedService<T>(
  body: (url: (path: string) => string, served: () => number) => Promise<T>,
): Promise<T> {
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: selfSigned("localhost"),
    fetch: () => {
      requests += 1
      return Response.json({})
    },
  })
  try {
    return await body(
      (path) => `https://localhost:${server.port}${path}`,
      () => requests,
    )
  } finally {
    await server.stop(true)
  }
}

export { withUntrustedService }
