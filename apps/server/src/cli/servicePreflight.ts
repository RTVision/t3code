import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import packageJson from "../../package.json" with { type: "json" };
import {
  installedLauncherVersion,
  runningLauncherVersion,
  runServicePreflight,
} from "../cloud/servicePreflight.ts";
import {
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "../cloud/serviceProtocol.ts";
import { databaseLiveBytes } from "../persistence/databaseMigrationHead.ts";
import { migrationPrefetchBytes } from "../persistence/Migrations.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import { hostShellWord } from "./invocation.ts";

import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

/**
 * A native PTY addon built for the wrong libc can load and then segfault on its
 * first spawn, which a running server only reaches once a terminal opens.
 * Spawning one here turns that crash into a failed preflight, so the candidate
 * runtime is rejected before it replaces a working one.
 */
export const checkPtySpawns = Effect.gen(function* () {
  if (yield* HostProcess.isWindows) return;
  const pty = yield* PtyAdapter.PtyAdapter;
  const exited = yield* Deferred.make<void>();
  const child = yield* pty.spawn({
    shell: "/bin/sh",
    args: ["-c", "exit 0"],
    cwd: "/",
    cols: 80,
    rows: 24,
    env: yield* HostProcess.Environment,
  });
  child.onExit(() => Deferred.doneUnsafe(exited, Effect.void));
  // Stays under the self-update caller's 30s limit so a stalled PTY fails here,
  // with the child cleaned up, rather than by the caller killing this process.
  yield* Deferred.await(exited).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () =>
        Effect.sync(() => child.kill()).pipe(
          Effect.andThen(Effect.die(new Error("The preflight PTY did not exit within 10s."))),
        ),
    }),
  );
}).pipe(
  // A host that cannot open PTYs at all fails the same way on every version;
  // blocking on it would only stop that host from ever updating.
  Effect.catchTags({ PtySpawnError: () => Effect.void }),
  Effect.provide(NodePtyAdapter.layer),
);

// Remote and local updates pass the same arguments, but only the server's own request runs here
// with its launcher's context and directly under it. CLIs that clear the context for a local update
// need no more; older ones pass it on, so there a thread id from a T3 terminal or agent marks it.
// A server can inherit a thread id too, so finding its launcher comes first.
export const trialUnderLauncher = Effect.fn("cli.service_preflight.trial")(function* (
  databasePath: string,
  launcherProtocol: number,
) {
  const environment = yield* HostProcess.Environment;
  const launcher = decodeServiceLauncherContext(environment[SERVICE_LAUNCHER_CONTEXT_ENV] ?? "");
  if (launcher === undefined) return undefined;
  // Only the running launcher can say this. The installed unit can name a newer runtime than the
  // one still running: a committed update repoints it without restarting the launcher.
  if (launcher.waitsForMigrations) return undefined;
  const running = yield* runningLauncherVersion;
  if (running === undefined && environment[AGENT_THREAD_ENV]) return undefined;
  const available = yield* HostProcess.AvailableMemoryBytes;
  const platform = yield* HostProcess.Platform;
  // The server's database is in <T3 home>/userdata. Always pass --base-dir so an outside shell's
  // T3CODE_HOME cannot redirect the update away from this service.
  const path = yield* Path.Path;
  const baseDir = path.dirname(path.dirname(databasePath));
  const home = `--base-dir ${hostShellWord(platform, baseDir)}`;
  return {
    updateCommand: `t3 update ${packageJson.version} --yes ${home}`,
    restartCommand: `t3 service restart ${home}`,
    runningLauncherVersion: running,
    // A server whose launcher cannot be told may not run under the service at all.
    nextLauncherVersion: running
      ? yield* installedLauncherVersion(baseDir).pipe(Effect.provide(ProcessRunner.layer))
      : undefined,
    launcherVersion:
      launcherProtocol === 3
        ? yield* installedLauncherVersion().pipe(Effect.provide(ProcessRunner.layer))
        : undefined,
    lastUpdate: launcher.update,
    liveBytes: databaseLiveBytes(databasePath),
    cacheBytes: migrationPrefetchBytes(available()),
  };
});

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    checkPtySpawns.pipe(
      Effect.andThen(trialUnderLauncher(databasePath, launcherProtocol)),
      Effect.flatMap((trial) =>
        Console.log(JSON.stringify(runServicePreflight({ databasePath, launcherProtocol, trial }))),
      ),
      Effect.asVoid,
    ),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
