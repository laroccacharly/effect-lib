#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { Command } from "effect/cli"
import packageJson from "../package.json" with { type: "json" }
import { layer } from "./credentials/keyring.ts"
import { defaultKeyring } from "./credentials/vault/client.ts"
import { keyringCommand } from "./keyring-command.ts"
import { portlessCommand } from "./portless-command.ts"
import { layer as registryLayer } from "./portless/registry.ts"

const elib = Command.make("elib").pipe(Command.withSubcommands([keyringCommand, portlessCommand]))

const services = Layer.mergeAll(layer(defaultKeyring()), registryLayer()).pipe(Layer.provideMerge(BunServices.layer))

Command.run(elib, { version: packageJson.version }).pipe(Effect.provide(services), BunRuntime.runMain)
