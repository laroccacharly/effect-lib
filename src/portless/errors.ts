import { Schema } from "effect"

export const CROSS_ORIGIN_MESSAGE = "Cross-origin requests are not allowed"
export const NON_LOOPBACK_HOST_MESSAGE = "Non-loopback Host header is not allowed"

// The SQLite registry could not be opened, read or written.
export class RegistryError extends Schema.TaggedError<RegistryError, { readonly brand: unique symbol }>()(
  "RegistryError",
  {
    path: Schema.String,
    cause: Schema.String,
  },
) {
  override get message(): string {
    return `portless registry ${this.path} failed: ${this.cause}`
  }
}

// No `<name>.url` file names a URL: the service is not running, or registered in another $PORTLESS_DIR.
export class ServiceNotRunning extends Schema.TaggedError<ServiceNotRunning, { readonly brand: unique symbol }>()(
  "ServiceNotRunning",
  {
    service: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `${this.service} is not running: no URL in ${this.path}`
  }
}

// The `<name>.url` file QML and other light clients read could not be written.
export class UrlFileError extends Schema.TaggedError<UrlFileError, { readonly brand: unique symbol }>()(
  "UrlFileError",
  {
    path: Schema.String,
    cause: Schema.String,
  },
) {
  override get message(): string {
    return `could not write ${this.path}: ${this.cause}`
  }
}
