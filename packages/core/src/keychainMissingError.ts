/**
 * The keychain holds no token for an account: the refusal a token lookup gives, with the account
 * it was for, so the setup can ask for that token in a secure prompt and store it. Its message is the
 * plain refusal and holds no token.
 */
export class MissingKeychainTokenError extends Error {
  readonly account: string

  constructor(message: string, account: string) {
    super(message)
    this.account = account
  }
}
