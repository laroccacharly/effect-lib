#!/usr/bin/env bun
// A CLI with a run-based service, as a consumer writes one; the tests drive it as a child process.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Effect, FileSystem } from "effect"
import { Command } from "effect/cli"
import { serviceCommand } from "../../src/systemd/index.ts"

// Read at install time and written into the unit, so the service sees the same values.
const fromEnv = (name: string, fallback: string) =>
  Effect.runSync(Config.String(name).pipe(Config.withDefault(fallback)))
const markerPath = fromEnv("MARKER_PATH", "")
const serviceName = fromEnv("SERVICE_NAME", "effect-lib-fixture")

// Leaves a marker, then stays up like a server.
const writeMarker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(markerPath, `ran ${process.pid}`)
  return yield* Effect.never
})

const service = serviceCommand({
  name: serviceName,
  description: "effect-lib fixture service",
  run: writeMarker,
  environment: { MARKER_PATH: markerPath },
  restart: "no",
  startAtLogin: false,
})

Command.make("fixture").pipe(
  Command.withSubcommands([service]),
  Command.run({ version: "0.0.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
)
