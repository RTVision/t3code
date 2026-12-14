import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import type { ServerSelfUpdateOutcome } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { checkDatabaseFile } from "./Migrations.ts";
import {
  decodeServiceLauncherContext,
  parseServiceState,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_STATE_FILE,
  type ServiceUpdateRecord,
} from "../cloud/serviceProtocol.ts";

const trialTable = "rtvision_v2_import_trial";
const TrialImport = Schema.Struct({
  update_id: Schema.NonEmptyString,
  from_version: Schema.NonEmptyString,
  target_version: Schema.NonEmptyString,
  phase: Schema.Literals(["imported", "prepared"]),
});
const decodeTrialImport = Schema.decodeUnknownSync(TrialImport);

const readTrialImport = (database: NodeSqlite.DatabaseSync) => {
  if (!database.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(trialTable)) {
    return undefined;
  }
  const rows = database.prepare(`SELECT * FROM ${trialTable}`).all();
  if (rows.length !== 1) throw new Error("The V2 trial import record is invalid.");
  return decodeTrialImport(rows[0]);
};

const matchesTrial = (update: ServiceUpdateRecord | undefined, trial: typeof TrialImport.Type) =>
  update?.id === trial.update_id &&
  update.fromVersion === trial.from_version &&
  update.targetVersion === trial.target_version;

const withDatabase = <A>(
  filename: string,
  readOnly: boolean,
  use: (db: NodeSqlite.DatabaseSync) => A,
) => {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    return use(database);
  } finally {
    database.close();
  }
};

export class V2DatabaseImportError extends Schema.TaggedError<V2DatabaseImportError>()(
  "V2DatabaseImportError",
  { sourcePath: Schema.String, destinationPath: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not copy the V1 database at ${this.sourcePath} to ${this.destinationPath}. The V1 database has not been migrated.`;
  }
}
const isV2DatabaseImportError = Schema.is(V2DatabaseImportError);

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

// V1 files predate auto_vacuum, and a page backup would keep that. VACUUM INTO compacts the copy and
// enables incremental mode, so the server can return freed pages; the worker keeps it off the event loop.
// Changing a mode that is already on needs a write, which the read-only source refuses.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(workerData.sourcePath, { readOnly: true });
try {
  if (database.prepare("PRAGMA auto_vacuum").get().auto_vacuum === 0) {
    database.exec("PRAGMA auto_vacuum = INCREMENTAL");
  }
  database.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
} finally {
  database.close();
}
`;

// Legacy names have no PID; newer copies stay while their process is alive.
const removeAbandonedCopies = Effect.fn("removeAbandonedCopies")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );
  for (const entry of entries) {
    const copy = /^\.v2-import-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(entry);
    if (copy === null || (copy[1] !== undefined && isProcessAlive(Number(copy[1])))) continue;
    yield* fs.remove(path.join(directory, entry), { recursive: true });
  }
});

/** Its copied legacy tables remain the source for lazy transcript import. */
export const initializeV2Database = Effect.fn("initializeV2Database")(function* (
  destinationPath: string,
  baseDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(destinationPath);
  const sourcePath = path.join(directory, "state.sqlite");
  const environment = yield* HostProcess.Environment;
  const rawContext = environment[SERVICE_LAUNCHER_CONTEXT_ENV];
  const context = rawContext === undefined ? undefined : decodeServiceLauncherContext(rawContext);
  const pending =
    context?.update?.status === "pending" &&
    path.normalize(context.update.dbPath) === path.normalize(sourcePath)
      ? context.update
      : undefined;
  yield* removeAbandonedCopies(directory).pipe(Effect.ignore({ log: true }));
  yield* Effect.gen(function* () {
    if (yield* fs.exists(destinationPath)) {
      const trial = yield* Effect.try({
        try: () => withDatabase(destinationPath, true, readTrialImport),
        catch: (cause) => new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
      });
      if (trial === undefined) return;
      if (rawContext !== undefined && context === undefined) {
        return yield* new V2DatabaseImportError({
          sourcePath,
          destinationPath,
          cause: new Error("The service launcher supplied invalid startup context."),
        });
      }
      const statePath = path.join(
        baseDir ?? path.dirname(directory),
        "runtime",
        SERVICE_STATE_FILE,
      );
      const state = (yield* fs.exists(statePath))
        ? parseServiceState(yield* fs.readFileString(statePath))
        : undefined;
      const outcome = matchesTrial(state?.update, trial)
        ? state?.update
        : matchesTrial(context?.update, trial)
          ? context?.update
          : undefined;
      if (outcome?.status === "committed") {
        yield* Effect.try({
          try: () =>
            withDatabase(destinationPath, false, (database) =>
              database.exec(`DROP TABLE ${trialTable}`),
            ),
          catch: (cause) => new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
        });
        return;
      }
      if (pending !== undefined && matchesTrial(pending, trial)) return;
      const rolledBack = outcome?.status === "rolled-back" || outcome?.status === "failed";
      if (!rolledBack && !(trial.phase === "imported" && pending !== undefined)) {
        return yield* new V2DatabaseImportError({
          sourcePath,
          destinationPath,
          cause: new Error(
            "The previous V2 trial may have committed. Its database was preserved; recovery requires a matching committed or rollback record.",
          ),
        });
      }
      if (!(yield* fs.exists(sourcePath))) {
        return yield* new V2DatabaseImportError({
          sourcePath,
          destinationPath,
          cause: new Error(
            "The V1 source for the failed V2 trial is missing. Its database was preserved.",
          ),
        });
      }
      // The previous trial is stopped. Remove its journal before publishing another snapshot.
      for (const suffix of ["-wal", "-shm", "-journal", ""]) {
        yield* fs.remove(`${destinationPath}${suffix}`, { force: true });
      }
    }
    if (!(yield* fs.exists(sourcePath))) return;
    if (rawContext !== undefined && context === undefined) {
      return yield* new V2DatabaseImportError({
        sourcePath,
        destinationPath,
        cause: new Error("The service launcher supplied invalid startup context."),
      });
    }
    const error = missingDatabaseError(destinationPath);
    if (error) return yield* error;
    const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
      directory,
      prefix: `.v2-import-${process.pid}-`,
    });
    const snapshotPath = path.join(temporaryDirectory, "snapshot.sqlite");
    yield* Effect.callback<void, V2DatabaseImportError>((resume) => {
      const fail = (cause: unknown) =>
        resume(Effect.fail(new V2DatabaseImportError({ sourcePath, destinationPath, cause })));
      const worker = new NodeWorkerThreads.Worker(snapshotWorkerSource, {
        eval: true,
        workerData: { sourcePath, snapshotPath },
      });
      worker.once("error", fail);
      worker.once("exit", (code) =>
        code === 0 ? resume(Effect.void) : fail(new Error(`Snapshot worker exited with ${code}`)),
      );
      // Interruption waits for the worker to exit before the scope removes its directory.
      return Effect.promise(() => worker.terminate());
    });
    if (pending !== undefined) {
      withDatabase(snapshotPath, false, (snapshot) => {
        // The published hard link must contain the marker without depending on scratch WAL files.
        snapshot.exec(
          `PRAGMA journal_mode = DELETE; CREATE TABLE ${trialTable} (update_id TEXT NOT NULL, from_version TEXT NOT NULL, target_version TEXT NOT NULL, phase TEXT NOT NULL);`,
        );
        snapshot
          .prepare(`INSERT INTO ${trialTable} VALUES (?, ?, ?, 'imported')`)
          .run(pending.id, pending.fromVersion, pending.targetVersion);
      });
    }
    // Publish only a complete snapshot, without replacing an existing V2 database.
    // Check the exact snapshot before it can become the permanent V2 database.
    yield* checkDatabaseFile(snapshotPath);
    yield* fs.link(snapshotPath, destinationPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        (_error) => Effect.void,
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      isV2DatabaseImportError(cause) || cause._tag === "MigrationError"
        ? cause
        : new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
    ),
  );
});

/** Mark commit intent before IPC, then retire ownership before startup accepts work. */
export const completeV2DatabaseTrial = Effect.fn("completeV2DatabaseTrial")(function* <E, R>(
  destinationPath: string,
  prepareTrial: Effect.Effect<ServerSelfUpdateOutcome | undefined, E, R>,
) {
  const path = yield* Path.Path;
  const sourcePath = path.join(path.dirname(destinationPath), "state.sqlite");
  const environment = yield* HostProcess.Environment;
  const rawContext = environment[SERVICE_LAUNCHER_CONTEXT_ENV];
  const context = rawContext === undefined ? undefined : decodeServiceLauncherContext(rawContext);
  const mark = (outcome?: ServerSelfUpdateOutcome) =>
    Effect.try({
      try: () =>
        withDatabase(destinationPath, false, (database) => {
          const trial = readTrialImport(database);
          if (trial === undefined) return;
          const update = outcome ?? context?.update;
          if (!matchesTrial(update, trial))
            throw new Error("The V2 import belongs to another service update.");
          if (outcome?.status === "committed") database.exec(`DROP TABLE ${trialTable}`);
          else if (update?.status === "pending")
            database.exec(`UPDATE ${trialTable} SET phase = 'prepared'`);
        }),
      catch: (cause) => new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
    });
  yield* mark();
  const outcome = yield* prepareTrial;
  if (outcome?.status === "committed") yield* mark(outcome);
  return outcome;
});
