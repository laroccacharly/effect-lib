// The serving side of the vault protocol, for the process that holds the vault.

import { Effect, Layer, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { socketServer } from "../../shared/socket-server.ts"
import { type CredentialsError } from "../keyring.ts"
import { resolveVaultSocket, VaultAnswer, type VaultOptions } from "./protocol.ts"

const SECRET_PATH = /^\/secrets\/([^/]+)$/u

const encodeAnswer = Schema.encodeSync(VaultAnswer)

const nameOf = (url: string) =>
  Option.fromNullishOr(SECRET_PATH.exec(new URL(url, "http://vault").pathname)?.[1]).pipe(
    Option.map(decodeURIComponent),
  )

const answer = Effect.fn("vault.answer")(function* <R>(
  lookup: (name: string) => Effect.Effect<VaultAnswer, CredentialsError, R>,
): Effect.fn.Return<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest | R> {
  const request = yield* HttpServerRequest.HttpServerRequest
  const name = nameOf(request.url)
  if (request.method !== "GET" || Option.isNone(name)) {
    return HttpServerResponse.text("Not found", { status: 404 })
  }
  const found = yield* lookup(name.value).pipe(
    Effect.catch((error) => Effect.succeed(VaultAnswer.cases.failed.make({ message: error.message }))),
  )
  return HttpServerResponse.jsonUnsafe(encodeAnswer(found))
})

// Answers GET /secrets/:name with `lookup` on the vault's socket, for as long as the layer lives.
export const vaultServer = <R>(
  lookup: (name: string) => Effect.Effect<VaultAnswer, CredentialsError, R>,
  options: VaultOptions = {},
) =>
  // oxlint-disable-next-line ts-lint/no-layer-unwrap -- BunHttpServer.layer takes the resolved socket path as a plain argument.
  Layer.unwrap(
    resolveVaultSocket(options).pipe(
      Effect.map((socket) => HttpServer.serve(answer(lookup)).pipe(Layer.provide(socketServer(socket)))),
    ),
  )
