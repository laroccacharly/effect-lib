import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { sqlCommand } from "../../src/sqlite-cli/index.ts"

// `bun sqlite-cli.ts <name> <database> sql <query>`: an app of that name mounting the command.
const [name = "", filename = "", ...args] = process.argv.slice(2)
const app = Command.make("app").pipe(Command.withSubcommands([sqlCommand({ name, filename })]))

Command.runWith(app, { version: "0.0.0" })(args).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
