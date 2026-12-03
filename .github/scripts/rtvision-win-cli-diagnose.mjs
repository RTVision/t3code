import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const caseInsensitiveEnv = new Map(
  Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]),
);
const systemEnv = Object.fromEntries(
  ["SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC"].flatMap((key) =>
    caseInsensitiveEnv.has(key) ? [[key, caseInsensitiveEnv.get(key)]] : [],
  ),
);
const portablePath = systemEnv.SYSTEMROOT ? NodePath.join(systemEnv.SYSTEMROOT, "System32") : "";
const statuses = new Map();

async function allocatePort() {
  const server = NodeNet.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function probe(port) {
  return new Promise((resolve) => {
    const request = NodeHttp.get(
      { host: "127.0.0.1", port, path: "/", timeout: 1000 },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          if (body.length < 500) body += chunk.slice(0, 500);
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, description: body.slice(0, 150) }),
        );
        response.on("error", (error) =>
          resolve({ status: "response error", description: error.code }),
        );
      },
    );
    request.on("timeout", () => request.destroy(new Error("request timeout")));
    request.on("error", (error) => resolve({ status: error.code ?? error.message }));
  });
}

async function run(name, executable, extraEnv) {
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "rtvision-probe-"));
  const home = NodePath.join(scratch, "home");
  await NodeFSP.mkdir(home);
  const port = await allocatePort();
  const child = NodeChildProcess.spawn(
    executable,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
    {
      cwd: NodePath.dirname(executable),
      env: {
        PATH: "",
        HOME: home,
        USERPROFILE: home,
        TMPDIR: scratch,
        TEMP: scratch,
        T3CODE_HOME: home,
        T3CODE_LOG_LEVEL: "Debug",
        T3CODE_TELEMETRY_ENABLED: "false",
        ...extraEnv,
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const output = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => output.push(chunk));
  }
  let spawnError;
  child.once("error", (error) => {
    spawnError = error.message;
  });
  const exited = new Promise((resolve) => child.once("close", resolve));
  const emissions = new Set();
  const deadline = Date.now() + 65_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || spawnError) break;
    const result = await probe(port);
    const description = JSON.stringify(result);
    if (!emissions.has(description)) {
      emissions.add(description);
      console.log(name, description);
    }
    if (result.status === 200) {
      ready = true;
      break;
    }
    await NodeTimersPromises.setTimeout(500);
  }
  statuses.set(name, { ready, exit: child.exitCode, spawnError });
  if (child.pid && child.exitCode === null) child.kill();
  await Promise.race([exited, NodeTimersPromises.setTimeout(3000)]);
  console.log(
    name,
    output
      .join("")
      .split(/\r?\n/u)
      .filter((line) => !/^\s*['"]\d+_|^\s*\.\.\. \d+ more items/u.test(line))
      .slice(-28)
      .join("\n"),
  );
}

async function executable(label) {
  const candidates = await NodeFSP.readdir(NodePath.resolve("probe", label), {
    withFileTypes: true,
  });
  const archiveRoot = candidates.find(
    (entry) => entry.isDirectory() && entry.name.startsWith("t3"),
  );
  if (!archiveRoot) throw new Error("Missing archive root for " + label);
  return NodePath.resolve("probe", label, archiveRoot.name, "t3.exe");
}

const [current, baseline] = await Promise.all([executable("current"), executable("baseline")]);
await Promise.all([
  run("baseline controlled", baseline, {}),
  run("candidate controlled", current, {}),
  run("candidate Windows system variables", current, systemEnv),
  run("candidate Windows system directory on PATH", current, { ...systemEnv, PATH: portablePath }),
]);
console.log(JSON.stringify(Object.fromEntries(statuses), null, 2));
