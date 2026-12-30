import { Array, Cache, Duration, Effect, Exit, Option, Schema } from "effect"
import { type HttpClient, HttpClientResponse } from "effect/http"

const A_RECORD = 1
const NXDOMAIN = 3

const DnsRecord = Schema.Struct({ type: Schema.Finite, TTL: Schema.Finite, data: Schema.String })
type DnsRecord = typeof DnsRecord.Type

const DnsAnswer = Schema.Struct({
  Status: Schema.optional(Schema.Finite),
  Answer: DnsRecord.pipe(Schema.Array, Schema.optional),
})

export type Resolution =
  | { readonly _tag: "Found"; readonly address: string; readonly ttl: number }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Unavailable" }

const parseAnswer = ({ Status, Answer = [] }: typeof DnsAnswer.Type): Resolution =>
  Array.findFirst(Answer, (record) => record.type === A_RECORD).pipe(
    Option.match({
      onSome: (record): Resolution => ({ _tag: "Found", address: record.data, ttl: record.TTL }),
      onNone: (): Resolution => {
        if (Status === NXDOMAIN) {
          return { _tag: "NotFound" }
        }
        return { _tag: "Unavailable" }
      },
    }),
  )

// Unavailable when the resolver fails or does not answer within 2 seconds; NotFound on NXDOMAIN.
const queryARecord = (http: HttpClient.HttpClient, resolver: string) => (hostname: string) =>
  http.get(resolver, { urlParams: { name: hostname, type: "A" }, headers: { accept: "application/dns-json" } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(DnsAnswer)),
    Effect.map(parseAnswer),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed((): Resolution => ({ _tag: "Unavailable" })),
  )

// Only positive A records are kept for their own TTL. Misses aren't kept, so a domain created a moment later resolves on the next request.
const recordTimeToLive = (exit: Exit.Exit<Resolution>) => {
  if (Exit.isSuccess(exit) && exit.value._tag === "Found") {
    return Duration.seconds(exit.value.ttl)
  }
  return Duration.zero
}

/** Resolves a hostname to an IPv4 address with the DNS over HTTPS JSON API at `resolver`, through `http`, cached by TTL. */
export const makeResolver = Effect.fnUntraced(function* makeResolver(http: HttpClient.HttpClient, resolver: string) {
  const cache = yield* Cache.makeWith(queryARecord(http, resolver), { capacity: 256, timeToLive: recordTimeToLive })
  return (hostname: string): Effect.Effect<Resolution> => Cache.get(cache, hostname)
})
