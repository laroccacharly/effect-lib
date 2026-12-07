import { Schema } from "effect"

// A live registered service.
export const ServiceEntry = Schema.Struct({
  name: Schema.String,
  instanceId: Schema.String,
  url: Schema.String,
  pid: Schema.Int,
  startedAt: Schema.Int,
})
export type ServiceEntry = typeof ServiceEntry.Type

// A lifecycle (`started`, `stopped`, `stale`) or custom event; `detail` is null in SQLite and JSON.
export const RegistryEvent = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  instanceId: Schema.String,
  kind: Schema.String,
  detail: Schema.OptionFromNullOr(Schema.String),
  at: Schema.Int,
})
export type RegistryEvent = typeof RegistryEvent.Type
