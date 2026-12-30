import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { runBun, runTest } from "./harness.ts"

const cli = Bun.fileURLToPath(new URL("fixtures/sqlite-cli.ts", import.meta.url))

const createNotes = (file: string) => {
  using db = new Database(file, { create: true })
  db.run("CREATE TABLE notes (id INTEGER, title TEXT, score REAL, data BLOB)")
  db.run(`INSERT INTO notes VALUES (9007199254740993, 'a "quoted", title', 1.5, x'00ff'), (2, NULL, NULL, NULL)`)
}

const countNotes = (file: string) => {
  using db = new Database(file, { readonly: true })
  return db.query("SELECT COUNT(*) AS total FROM notes").get()
}

// Runs a query that must fail, returning what the CLI printed.
const failure = Effect.fnUntraced(function* (database: string, query: string, output: string) {
  const { stdout, stderr, code } = yield* runBun([cli, "app", database, "sql", query, "-o", output], {})
  expect(Number(code)).toBe(1)
  expect(stdout + stderr).not.toContain("    at ")
  return stdout + stderr
})

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped()
  const database = path.join(directory, "app.db")
  createNotes(database)
  return { fs, database, missing: path.join(directory, "missing.db"), output: path.join(directory, "new", "out.csv") }
})

test("writes a query's rows as CSV, keeping large integers exact", () =>
  runTest(
    Effect.gen(function* () {
      const { fs, database, output } = yield* setup
      const { stdout, code } = yield* runBun([cli, "app", database, "sql", "SELECT * FROM notes", "-o", output], {})
      expect(Number(code)).toBe(0)
      expect(stdout).toBe(`2 rows written to ${output}\n`)
      const csv = yield* fs.readFileString(output)
      expect(csv).toBe('id,title,score,data\n9007199254740993,"a ""quoted"", title",1.5,00ff\n2,,,\n')
    }),
  ))

test("writes to a timestamped file under /tmp/<name> by default", () =>
  runTest(
    Effect.gen(function* () {
      const { fs, database } = yield* setup
      const name = `effect-lib-test-${process.pid}`
      yield* Effect.addFinalizer(() => fs.remove(`/tmp/${name}`, { recursive: true, force: true }).pipe(Effect.ignore))
      const { stdout } = yield* runBun([cli, name, database, "sql", "SELECT 1 AS one"], {})
      expect(stdout).toMatch(new RegExp(`^1 rows written to /tmp/${name}/query-\\d+\\.csv\\n$`, "u"))
      const [file] = yield* fs.readDirectory(`/tmp/${name}`)
      const csv = yield* fs.readFileString(`/tmp/${name}/${file}`)
      expect(csv).toBe("one\n1\n")
    }),
  ))

test("says when a query returns no rows", () =>
  runTest(
    Effect.gen(function* () {
      const { fs, database, output } = yield* setup
      const { stdout, code } = yield* runBun(
        [cli, "app", database, "sql", "SELECT * FROM notes WHERE id = 0", "-o", output],
        {},
      )
      expect(Number(code)).toBe(0)
      expect(stdout).toBe(`No rows; wrote an empty file to ${output}\n`)
      const csv = yield* fs.readFileString(output)
      expect(csv).toBe("")
    }),
  ))

test("refuses writes and reports SQLite's reason without a stack trace", () =>
  runTest(
    Effect.gen(function* () {
      const { fs, database, missing, output } = yield* setup
      const write = yield* failure(database, "WITH one AS (SELECT 1) DELETE FROM notes", output)
      const badColumn = yield* failure(database, "SELECT nope", output)
      const noDatabase = yield* failure(missing, "SELECT 1", output)
      const created = yield* Effect.all([fs.exists(missing), fs.exists(output)], { concurrency: 1 })
      expect(write).toContain("attempt to write a readonly database")
      expect(countNotes(database)).toEqual({ total: 2 })
      expect(badColumn).toContain("no such column: nope")
      expect(noDatabase).toContain(`Query on ${missing} failed: unable to open database file`)
      expect(created).toEqual([false, false])
    }),
  ))

test("a query cannot create a file through VACUUM INTO, alone or after another statement", () =>
  runTest(
    Effect.gen(function* () {
      const { fs, database, output } = yield* setup
      const copy = `${database}.copy`
      const alone = yield* failure(database, `VACUUM INTO '${copy}'`, output)
      const commented = yield* failure(database, `/* SELECT */ VACUUM INTO '${copy}'`, output)
      yield* runBun([cli, "app", database, "sql", `SELECT 1; VACUUM INTO '${copy}'`, "-o", output], {})
      const copied = yield* fs.exists(copy)
      expect(alone).toContain("must start with SELECT or WITH")
      expect(commented).toContain("must start with SELECT or WITH")
      expect(copied).toBe(false)
    }),
  ))
