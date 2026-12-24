import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { afterEach, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { fixPath } from "../os-jank.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ForgejoCli from "@t3tools/source-control-forgejo/server/ForgejoCli";

afterEach(() => vi.unstubAllEnvs());

const layer = Layer.mergeAll(
  Layer.unwrap(
    Effect.map(VcsProcess.VcsProcess, (process) =>
      TestSourceControlHost.layer({ process: { run: process.run } }),
    ),
  ).pipe(Layer.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)))),
  NodeServices.layer,
  FetchHttpClient.layer,
);

const fixture = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tea-config-" });
  const binaries = path.join(root, "bin");
  const wrappers = path.join(root, "wrappers");
  const managed = path.join(root, "managed");
  const personal = path.join(root, "personal");
  for (const directory of [binaries, wrappers, managed, personal]) {
    yield* fs.makeDirectory(directory);
  }
  for (const [directory, contents] of [
    [managed, "managed-login"],
    [personal, "personal-login"],
  ] as const) {
    yield* fs.writeFileString(path.join(directory, "login"), contents);
  }
  for (const command of ["tea", "fj", "gt"]) {
    const executable = path.join(binaries, command);
    yield* fs.writeFileString(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
process.stdout.write(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "login")));
`,
    );
    yield* fs.chmod(executable, 0o755);
  }
  const wrapper = path.join(wrappers, "tea");
  yield* fs.writeFileString(wrapper, "#!/bin/sh\nexit 99\n");
  yield* fs.chmod(wrapper, 0o755);
  const shell = path.join(root, "login-shell");
  yield* fs.writeFileString(
    shell,
    `#!/bin/sh
printf '%s\\n' '__T3CODE_ENV_PATH_START__' '${binaries}' '__T3CODE_ENV_PATH_END__'
`,
  );
  yield* fs.chmod(shell, 0o755);
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("PATH", `${wrappers}:${(yield* HostProcess.Environment).PATH ?? ""}`);
  vi.stubEnv("XDG_CONFIG_HOME", personal);
  vi.stubEnv("T3CODE_TEA_CONFIG_HOME", managed);
  yield* fixPath();
  expect((yield* HostProcess.Environment).PATH?.split(":")[0]).toBe(binaries);
  return { root, personal };
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps the managed tea login after startup bypasses the PATH wrapper",
  () =>
    Effect.gen(function* () {
      const { root, personal } = yield* fixture();
      const cli = yield* ForgejoCli.make;
      for (const command of [undefined, "tea", "fj", "gt"] as const) {
        const result = yield* cli.execute({
          ...(command ? { command } : {}),
          cwd: root,
          args: [],
        });
        expect(result.stdout).toBe(command === "tea" ? "managed-login" : "personal-login");
      }
      expect((yield* HostProcess.Environment).XDG_CONFIG_HOME).toBe(personal);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses the normal tea configuration when no managed config is selected",
  () =>
    Effect.gen(function* () {
      const { root } = yield* fixture();
      for (const configHome of [undefined, "", "   "]) {
        vi.stubEnv("T3CODE_TEA_CONFIG_HOME", configHome);
        const cli = yield* ForgejoCli.make;
        expect((yield* cli.execute({ cwd: root, command: "tea", args: [] })).stdout).toBe(
          "personal-login",
        );
      }
    }).pipe(Effect.provide(layer), Effect.scoped),
);
