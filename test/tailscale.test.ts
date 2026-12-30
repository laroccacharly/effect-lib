import { afterAll, beforeEach, expect, spyOn, test } from "bun:test"
import { Array, Config, Effect, FileSystem, Option, Path, Record, Schema, type Scope, Stream, String } from "effect"
import { Command } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { install, serviceCommand } from "../src/systemd/index.ts"
import {
  firstAutomaticPort,
  Publication,
  publicUrl,
  serve,
  serveOnFreePort,
  tailnetUrl,
  tailscaleCommand,
  terminalQrCode,
  unserve,
  unserveIfOurs,
  urlFromDnsName,
} from "../src/tailscale/index.ts"
import { qrMatrix } from "../src/tailscale/qr-matrix.ts"
import { isLive, runTest, type TestServices } from "./harness.ts"

const run = <A, E>(effect: Effect.Effect<A, E, TestServices | Scope.Scope>) => runTest(effect)

test("the URL leaves out port 443 and the DNS name's trailing dot", () => {
  expect(urlFromDnsName("box.tail.ts.net.", 443)).toBe("https://box.tail.ts.net")
  expect(urlFromDnsName("box.tail.ts.net.", 8443)).toBe("https://box.tail.ts.net:8443")
})

test("a QR code refuses text longer than it can hold", () =>
  run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(terminalQrCode(`https://${String.repeat(100)("a")}`))
      expect(error.message).toContain("longer than 106 bytes")
    }),
  ))

// The matrix as a PBM image, 4 pixels a module with a 4 module margin, for zbarimg.
const pbm = (modules: ReadonlyArray<ReadonlyArray<boolean>>) => {
  const side = (modules.length + 8) * 4
  const pixel = (x: number, y: number) => Number(modules[Math.floor(y / 4) - 4]?.[Math.floor(x / 4) - 4] === true)
  const rows = Array.makeBy(side, (y) =>
    Array.join(
      Array.makeBy(side, (x) => globalThis.String(pixel(x, y))),
      " ",
    ),
  )
  return `P1\n${side} ${side}\n${Array.join(rows, "\n")}\n`
}

// What zbarimg reads from the image at `path`.
const scan = (path: string) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.spawn(ChildProcess.make("zbarimg", ["--quiet", "--raw", path], { stdin: "ignore" })).pipe(
      Effect.flatMap((handle) => handle.stdout.pipe(Stream.decodeText, Stream.mkString)),
      Effect.map(String.trimEnd),
      Effect.scoped,
    ),
  )

test.skipIf(Bun.which("zbarimg") === null)(
  "QR codes decode back to their text, from a single letter to the longest that fits",
  () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped()
        const image = path.join(directory, "qr.pbm")
        const texts = [
          "a",
          "https://box.tail.ts.net",
          "https://gmk.tail2b871c.ts.net:8447",
          "héllo ✓",
          String.repeat(43)("x"),
          String.repeat(78)("y"),
          String.repeat(106)("z"),
        ]
        for (const text of texts) {
          yield* fs.writeFileString(image, pbm(qrMatrix(new TextEncoder().encode(text))))
          const decoded = yield* scan(image)
          expect(decoded).toBe(text)
        }
      }),
    ),
)

// A fake tailscale first on PATH: it logs each call, keeps the serve mappings in a JSON file and answers like the real CLI.
const fakeTailscale = (root: string) => `#!/bin/sh
echo "$*" >> ${root}/calls
if [ -f ${root}/down ]; then echo "Tailscale is stopped." >&2; exit 1; fi
echo "Warning: client version differs from tailscaled" >&2
case "$*" in
  "status --json") echo '{"Self":{"DNSName":"box.tail.ts.net."}}' ;;
  "status") echo "100.1.2.3 box" ;;
  "serve status --json") cat ${root}/serve.json 2>/dev/null || echo '{}' ;;
  "serve status") echo "https://box.tail.ts.net:8443" ;;
  "serve --bg --https="*) port=\${3#--https=}; echo "{\\"TCP\\":{\\"$port\\":{\\"HTTPS\\":true}},\\"Web\\":{\\"box.tail.ts.net:$port\\":{\\"Handlers\\":{\\"/\\":{\\"Proxy\\":\\"$4\\"}}}}}" > ${root}/serve.json ;;
  *" off") if [ -f ${root}/deny ]; then echo "Access denied" >&2; exit 1; fi; rm ${root}/serve.json ;;
  *) exit 2 ;;
esac
`

const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectory({ prefix: "tailscale-" })
  yield* fs.writeFileString(`${root}/tailscale`, fakeTailscale(root))
  yield* fs.chmod(`${root}/tailscale`, 0o755)
  const realPath = yield* Config.String("PATH").pipe(Config.withDefault(""))
  return { root, realPath }
})

const { root, realPath } = await runTest(setUp)
const calls = `${root}/calls`
const serveState = `${root}/serve.json`

// The library runs tailscale as a child process, which inherits this process's environment.
if (!isLive) {
  // oxlint-disable-next-line effecttsgo/process-env -- puts the fake first on the PATH those children see
  process.env["PATH"] = `${root}:${realPath}`
}
afterAll(() => {
  // oxlint-disable-next-line effecttsgo/process-env -- restores the PATH
  process.env["PATH"] = realPath
  return runTest(FileSystem.FileSystem.use((fs) => fs.remove(root, { recursive: true, force: true })))
})

beforeEach(() =>
  runTest(
    FileSystem.FileSystem.use((fs) =>
      fs.remove(calls, { force: true }).pipe(Effect.andThen(fs.remove(serveState, { force: true }))),
    ),
  ),
)

// Every call the fake tailscale got, in order.
const calledWith = FileSystem.FileSystem.use((fs) => fs.readFileString(calls)).pipe(
  Effect.map((text) => String.split(String.trim(text), "\n")),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
)

// What `effect` prints with console.log, one line per call.
const captureLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lines: string[] = []
      const log = spyOn(console, "log").mockImplementation((line: string) => lines.push(line))
      return { lines, log }
    }),
    ({ lines }) => effect.pipe(Effect.map(() => Array.join(lines, "\n"))),
    ({ log }) => Effect.sync(() => log.mockRestore()),
  )

const command = tailscaleCommand({
  name: "memo",
  ports: Effect.succeed({ serverPort: 3000, tailscalePort: 8443 }),
  health: (serverPort) => Effect.succeed(`memo server: OK on ${serverPort}`),
})
const runCli = (args: ReadonlyArray<string>) => captureLogs(Command.runWith(command, { version: "0.0.0" })(args))

const servedCalls = calledWith.pipe(Effect.map(Array.filter(String.startsWith("serve --bg"))))
const offCalls = calledWith.pipe(Effect.map(Array.filter(String.endsWith(" off"))))

test.skipIf(isLive)("install serves the server port on the tailscale port and prints health and URL", () =>
  run(
    Effect.gen(function* () {
      const output = yield* runCli(["install"])
      const made = yield* calledWith
      expect(made).toContain("serve --bg --https=8443 http://127.0.0.1:3000")
      expect(output).toContain("memo server: OK on 3000")
      expect(output).toContain("URL: https://box.tail.ts.net:8443")
    }),
  ),
)

test.skipIf(isLive)("install again is a no-op, and url --qr draws the URL", () =>
  run(
    Effect.gen(function* () {
      yield* runCli(["install"])
      yield* runCli(["install"])
      const output = yield* runCli(["url", "--qr"])
      expect(output).toStartWith("URL: https://box.tail.ts.net:8443\n")
      expect(output).toContain("▄")
    }),
  ),
)

test.skipIf(isLive)("install refuses a tailscale port that already serves another app", () =>
  run(
    Effect.gen(function* () {
      yield* serve({ serverPort: 7300, tailscalePort: 8443 })
      const error = yield* Effect.flip(serve({ serverPort: 3000, tailscalePort: 8443 }))
      expect(error.message).toContain("https port 8443 already serves http://127.0.0.1:7300")
      const served = yield* servedCalls
      expect(served).toEqual(["serve --bg --https=8443 http://127.0.0.1:7300"])
    }),
  ),
)

test.skipIf(isLive)("uninstall turns off only its port and succeeds when nothing is served", () =>
  run(
    Effect.gen(function* () {
      yield* runCli(["install"])
      yield* runCli(["uninstall"])
      const output = yield* runCli(["uninstall"])
      const off = yield* offCalls
      expect(off).toEqual(["serve --https=8443 off"])
      expect(output).toBe("Stopped serving memo on the tailnet at https port 8443")
    }),
  ),
)

// A marker file the fake tailscale checks, present until the scope closes.
const marker = (name: string) =>
  FileSystem.FileSystem.use((fs) =>
    Effect.acquireRelease(fs.writeFileString(`${root}/${name}`, ""), () =>
      fs.remove(`${root}/${name}`, { force: true }).pipe(Effect.ignore),
    ),
  )

test.skipIf(isLive)("uninstall reports a failure to turn the port off", () =>
  run(
    Effect.gen(function* () {
      yield* runCli(["install"])
      yield* marker("deny")
      const error = yield* Effect.flip(unserve(8443))
      expect(error.message).toStartWith("tailscale serve --https=8443 off exited with 1: ")
      expect(error.message).toEndWith("Access denied")
    }),
  ),
)

test.skipIf(isLive)("status prints tailscale status, the serve configuration, health and URL", () =>
  run(
    Effect.gen(function* () {
      const output = yield* runCli(["status"])
      expect(output).toBe(
        "Tailscale status:\n100.1.2.3 box\nTailscale serve configuration:\nhttps://box.tail.ts.net:8443\nmemo server: OK on 3000\nURL: https://box.tail.ts.net:8443",
      )
    }),
  ),
)

const ServeState = Schema.fromJsonString(
  Schema.Struct({
    TCP: Schema.Record(Schema.String, Schema.Struct({ HTTPS: Schema.Boolean })),
    Web: Schema.Record(
      Schema.String,
      Schema.Struct({ Handlers: Schema.Record(Schema.String, Schema.Struct({ Proxy: Schema.String })) }),
    ),
  }),
)

// Mappings other apps already have, as `tailscale serve status --json` lists them.
const existingMappings = Effect.fn("tailscale.test.existingMappings")(function* (
  mappings: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* Schema.encodeEffect(ServeState)({
    TCP: Record.map(mappings, () => ({ HTTPS: true })),
    Web: Record.fromEntries(
      Array.map(Record.toEntries(mappings), ([port, proxy]) => [
        `box.tail.ts.net:${port}`,
        { Handlers: { "/": { Proxy: proxy } } },
      ]),
    ),
  })
  yield* fs.writeFileString(serveState, text)
})

test.skipIf(isLive)(
  "serveOnFreePort takes the first https port from the first automatic one up that has no mapping",
  () =>
    run(
      Effect.gen(function* () {
        yield* existingMappings({
          443: "http://127.0.0.1:3773",
          [firstAutomaticPort]: "http://127.0.0.1:7300",
          [firstAutomaticPort + 1]: "http://127.0.0.1:7301",
        })
        const tailscalePort = yield* serveOnFreePort(3000)
        expect(tailscalePort).toBe(firstAutomaticPort + 2)
        const made = yield* calledWith
        expect(made).toContain(`serve --bg --https=${firstAutomaticPort + 2} http://127.0.0.1:3000`)
      }),
    ),
)

test.skipIf(isLive)("serveOnFreePort keeps the port already serving the server", () =>
  run(
    Effect.gen(function* () {
      yield* existingMappings({
        [firstAutomaticPort]: "http://127.0.0.1:7300",
        [firstAutomaticPort + 5]: "http://127.0.0.1:3000",
      })
      const tailscalePort = yield* serveOnFreePort(3000)
      expect(tailscalePort).toBe(firstAutomaticPort + 5)
      const served = yield* servedCalls
      expect(served).toEqual([])
    }),
  ),
)

test.skipIf(isLive)("unserveIfOurs turns off the port only while it still serves the server", () =>
  run(
    Effect.gen(function* () {
      yield* existingMappings({ [firstAutomaticPort]: "http://127.0.0.1:7300" })
      const notOurs = yield* unserveIfOurs({ serverPort: 3000, tailscalePort: firstAutomaticPort })
      expect(notOurs).toBe(false)
      const ours = yield* unserveIfOurs({ serverPort: 7300, tailscalePort: firstAutomaticPort })
      expect(ours).toBe(true)
      const off = yield* offCalls
      expect(off).toEqual([`serve --https=${firstAutomaticPort} --set-path=/ off`])
    }),
  ),
)

// Simulates a stopped tailscaled while `effect` runs.
const whileTailscaleIsDown = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  marker("down").pipe(Effect.andThen(effect), Effect.scoped)

test.skipIf(isLive)("tailnetUrl is none while tailscale is down", () =>
  run(
    Effect.gen(function* () {
      const up = yield* tailnetUrl(8443)
      expect(up).toEqual(Option.some("https://box.tail.ts.net:8443"))
      const down = yield* whileTailscaleIsDown(tailnetUrl(8443))
      expect(down).toEqual(Option.none())
    }),
  ),
)

const publishedUrl = (serverPort: number) =>
  Publication.use((publication) => Effect.succeed(publication.url)).pipe(
    Effect.provide(Publication.onDemand(serverPort)),
  )

test.skipIf(isLive)("Publication.onDemand publishes while the layer lives, then removes the mapping", () =>
  run(
    Effect.gen(function* () {
      const url = yield* publishedUrl(3000)
      expect(url).toEqual(Option.some(`https://box.tail.ts.net:${firstAutomaticPort}`))
      const off = yield* offCalls
      expect(off).toEqual([`serve --https=${firstAutomaticPort} --set-path=/ off`])
    }),
  ),
)

test.skipIf(isLive)("Publication.onDemand leaves the server unpublished, not failed, while tailscale is down", () =>
  run(
    Effect.gen(function* () {
      const url = yield* whileTailscaleIsDown(publishedUrl(3000))
      expect(url).toEqual(Option.none())
    }),
  ),
)

test.skipIf(isLive)("a service whose tailscale port serves another app fails to install before writing its unit", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* existingMappings({ 8443: "http://127.0.0.1:7300" })
      const unitDir = yield* fs.makeTempDirectoryScoped({ prefix: "units-" })
      const config = { name: "memo", description: "memo", run: Effect.void, unitDir, port: 3000, tailscalePort: 8443 }
      const error = yield* Effect.flip(install(config))
      expect(error.message).toContain("https port 8443 already serves http://127.0.0.1:7300")
      const written = yield* fs.exists(`${unitDir}/memo.service`)
      expect(written).toBe(false)
    }),
  ),
)

const runServiceCli = (
  args: ReadonlyArray<string>,
  ports: { readonly port: number; readonly tailscalePort?: number } = { port: 3000, tailscalePort: 8443 },
) => {
  const service = serviceCommand({ name: "memo", description: "memo", run: Effect.void, ...ports })
  return captureLogs(Command.runWith(service, { version: "0.0.0" })(args))
}

test.skipIf(isLive)("service url prints the URL and its QR code, and only the URL with --no-qr", () =>
  run(
    Effect.gen(function* () {
      const withQr = yield* runServiceCli(["url"])
      expect(withQr).toStartWith("https://box.tail.ts.net:8443\n")
      expect(withQr).toContain("▄")
      const withoutQr = yield* runServiceCli(["url", "--no-qr"])
      expect(withoutQr).toBe("https://box.tail.ts.net:8443")
    }),
  ),
)

test.skipIf(isLive)("service url is the local one when the service is not published on the tailnet", () =>
  run(
    Effect.gen(function* () {
      const url = yield* runServiceCli(["url", "--no-qr"], { port: 3000 })
      expect(url).toBe("http://127.0.0.1:3000")
      const made = yield* calledWith
      expect(made).toEqual([])
    }),
  ),
)

// On the real tailnet, on an HTTPS port no app uses; needs tailscale up with this user as operator.
test.skipIf(!isLive)("live: serves a port on the tailnet, then turns it off", () =>
  run(
    Effect.gen(function* () {
      const ports = { serverPort: 39_999, tailscalePort: 18_443 }
      yield* Effect.acquireRelease(serve(ports), () => unserve(ports.tailscalePort).pipe(Effect.ignore))
      const url = yield* publicUrl(ports.tailscalePort)
      expect(url).toMatch(/^https:\/\/[^/]+\.ts\.net:18443$/u)
      const error = yield* Effect.flip(serve({ ...ports, serverPort: 39_998 }))
      expect(error.message).toContain("already serves http://127.0.0.1:39999")
    }),
  ),
)
