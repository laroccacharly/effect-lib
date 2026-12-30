import { isIP } from "node:net"
import { Effect, Layer, Option, String } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http"
import { makeResolver, type Resolution } from "./resolver.ts"

// Cloudflare's DNS over HTTPS, reached by address, so finding it needs no resolver.
export const RESOLVER = "https://1.1.1.1/dns-query"

export interface CloudflareDnsOptions {
  // Defaults to RESOLVER; tests point it at a local server.
  readonly resolver?: string
}

type Resolve = (hostname: string) => Effect.Effect<Resolution>

// Addresses and localhost are the machine's to reach.
const isAddressOrLocalhost = (hostname: string) =>
  isIP(String.replace(/^\[(.*)\]$/u, "$1")(hostname)) !== 0 ||
  hostname === "localhost" ||
  String.endsWith(".localhost")(hostname)

// The request sent to `address`, still naming its host in the Host header. A string url keeps its url params.
const atAddress = (request: HttpClientRequest.HttpClientRequest, url: URL, address: string) => {
  const atAddressUrl = new URL(url)
  atAddressUrl.hostname = address
  return request.pipe(HttpClientRequest.setUrl(atAddressUrl.href), HttpClientRequest.setHeader("host", url.host))
}

// Bun's fetch checks the certificate against `tls.serverName`, the hostname, rather than the address it connects to.
const checkingCertificateFor =
  (hostname: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(FetchHttpClient.RequestInit).pipe(
      Effect.flatMap((current) => {
        const base: BunFetchRequestInit = Option.getOrElse(current, () => ({}))
        const init: BunFetchRequestInit = { ...base, tls: { ...base.tls, serverName: hostname } }
        return Effect.provideService(effect, FetchHttpClient.RequestInit, init)
      }),
    )

// Sends `request` to the address `resolve` gives its host. Falls back to the machine's resolver only when Cloudflare
// DNS is unavailable; NXDOMAIN fails without touching the machine's resolver so its negative cache isn't poisoned.
const executeAtResolvedAddress = (client: HttpClient.HttpClient, resolve: Resolve) =>
  Effect.fnUntraced(function* executeAtResolvedAddress(request: HttpClientRequest.HttpClientRequest) {
    const url = URL.parse(request.url)
    if (url === null || isAddressOrLocalhost(url.hostname)) {
      return yield* client.execute(request)
    }
    const resolution = yield* resolve(url.hostname)
    if (resolution._tag === "NotFound") {
      return yield* new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          description: `${url.hostname} has no DNS record (NXDOMAIN)`,
        }),
      })
    }
    if (resolution._tag === "Unavailable") {
      return yield* client.execute(request)
    }
    return yield* client.execute(atAddress(request, url, resolution.address)).pipe(checkingCertificateFor(url.hostname))
  })

const resolvingWith = (client: HttpClient.HttpClient, resolve: Resolve): HttpClient.HttpClient => {
  const execute = executeAtResolvedAddress(client, resolve)
  return HttpClient.makeWith(
    (request: Effect.Effect<HttpClientRequest.HttpClientRequest>) => request.pipe(Effect.flatMap(execute)),
    Effect.succeed,
  )
}

/**
 * The IPv4 address Cloudflare's DNS over HTTPS gives `hostname`, asked through the app's HttpClient: for a client that
 * can't use `layer`, such as a browser given `--host-resolver-rules`. None when Cloudflare has no address or no answer
 * in time.
 */
export const lookup = Effect.fnUntraced(function* lookup(hostname: string, options: CloudflareDnsOptions = {}) {
  const client = yield* HttpClient.HttpClient
  const resolve = yield* makeResolver(client, options.resolver ?? RESOLVER)
  const resolution = yield* resolve(hostname)
  if (resolution._tag === "Found") {
    return Option.some(resolution.address)
  }
  return Option.none<string>()
})

/**
 * Bun's fetch HttpClient, resolving hosts through Cloudflare's DNS over HTTPS instead of the machine's resolver, which a
 * VPN may point at a server still caching "not found" from before a new domain existed. Answers are cached for their TTL.
 */
export const layer = (options: CloudflareDnsOptions = {}): Layer.Layer<HttpClient.HttpClient> =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const resolve = yield* makeResolver(client, options.resolver ?? RESOLVER)
      return resolvingWith(client, resolve)
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer))
