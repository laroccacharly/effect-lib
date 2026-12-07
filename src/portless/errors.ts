import { Schema } from "effect"

export const CROSS_ORIGIN_MESSAGE = "Cross-origin requests are not allowed"
export const NON_LOOPBACK_HOST_MESSAGE = "Non-loopback Host header is not allowed"

export class PortlessError extends Schema.TaggedError<PortlessError>()("PortlessError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export const portlessFailure = (path: string, action: string) => <C>(cause: C) =>
  new PortlessError({ path, message: `could not ${action} ${path}: ${String(cause)}` })
