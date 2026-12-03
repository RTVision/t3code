import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  terminalAllowed: new Set<string>(),
  choice: null as { kind: "gui"; editor: "cursor" } | { kind: "terminal"; editor: "neovim" } | null,
  run: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (compute: () => unknown) => compute(),
  useEffect: vi.fn(),
}));
vi.mock("./editorPreferenceStorage", () => ({
  useEditorPreference: (key: string, fallback: unknown) => [
    key === "t3code:editor-choice:v1" ? state.choice : fallback,
    state.setPreference,
  ],
}));
vi.mock("./terminalEditors", () => ({
  useTerminalEditor: () => ({
    capability: { preferenceKey: "", state: "unavailable" },
    connected: false,
    refresh: vi.fn(),
  }),
  invalidateTerminalEditors: vi.fn(),
}));
vi.mock("./remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
  useRemoteCapableEditors: () => [],
  openRemoteEditorUrl: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (environmentId: string) => state.allowed.has(environmentId),
}));
vi.mock("./state/shell", () => ({
  shellEnvironment: { openInEditor: { permissionAtom: (environmentId: string) => environmentId } },
}));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./state/session", () => ({
  useEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope
      ? state.allowed.has(environmentId)
      : scope === AuthTerminalOperateScope && state.terminalAllowed.has(environmentId),
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope
      ? state.allowed.has(environmentId)
      : scope === AuthTerminalOperateScope && state.terminalAllowed.has(environmentId),
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useEditorDispatch, useOpenInPreferredEditor } from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.terminalAllowed.clear();
  state.choice = null;
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash<unknown>(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("checks revocation and regrant when a retained editor callback is invoked", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.allowed.delete(secondary);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();

  state.allowed.add(secondary);
  expect(await open("/work/readme.md:5")).toMatchObject({ _tag: "Success", value: "vscode" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md:5", editor: "vscode" },
  });
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("keeps the stored available editor for an authorized launch", async () => {
  state.allowed.add(secondary);
  state.choice = { kind: "gui", editor: "cursor" };
  const open = useOpenInPreferredEditor(secondary, ["vscode", "cursor"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "cursor" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "cursor" },
  });
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("returns the existing failures for a missing environment or editor", async () => {
  state.allowed.add(secondary);
  expect((await useOpenInPreferredEditor(null, ["vscode"])("/work"))._tag).toBe("Failure");
  expect((await useOpenInPreferredEditor(secondary, [])("/work"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();
});

it("requires terminal permission for a saved Neovim choice before invoking desktop IPC", async () => {
  state.allowed.add(secondary);
  state.choice = { kind: "terminal", editor: "neovim" };
  const result = await useOpenInPreferredEditor(secondary, ["vscode"])("/work/readme.md");
  assert(result._tag === "Failure");
  expect(Cause.squash<unknown>(result.cause)).toMatchObject({
    requiredScope: AuthTerminalOperateScope,
  });
  expect(state.run).not.toHaveBeenCalled();
});

it("reveals a file through the shared dispatch without changing editor preferences", async () => {
  state.allowed.add(secondary);
  const dispatch = useEditorDispatch(secondary, ["file-manager"]);
  expect(
    await dispatch.open(
      { kind: "file", path: "/work/readme.md" },
      { kind: "gui", editor: "file-manager" },
      { reveal: true },
    ),
  ).toMatchObject({ _tag: "Success" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md", editor: "file-manager", reveal: true },
  });
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("does not apply file-manager reveal semantics to a code editor", async () => {
  state.allowed.add(secondary);
  const dispatch = useEditorDispatch(secondary, ["vscode"]);
  await dispatch.open(
    { kind: "file", path: "/work/readme.md" },
    { kind: "gui", editor: "vscode" },
    { reveal: true },
  );
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md", editor: "vscode" },
  });
});

it.each(["read", "write"] as const)(
  "opens an available editor when its preference %s fails",
  async (operation) => {
    state.allowed.add(secondary);
    const preference = operation === "read" ? state.getPreference : state.setPreference;
    preference.mockImplementationOnce(() => {
      throw new Error("Preference storage unavailable");
    });
    using _warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await expect(open("/work/readme.md:5")).resolves.toMatchObject({
      _tag: "Success",
      value: "vscode",
    });
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd: "/work/readme.md:5", editor: "vscode" },
    });
  },
);

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  [
    "file://foreign/share/read%20me.md:12#L5",
    String.raw`\\foreign\share\read me.md:12`,
    { line: 5 },
  ],
  ["file:///work/report.txt:12", "/work/report.txt:12", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("keeps an existing editor as the default when Devin is installed", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["devin", "webstorm", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "webstorm" });
});

it("keeps the file manager default until Devin is selected", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["devin", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "file-manager" });
});

it("opens a saved Devin preference", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("devin");
  const open = useOpenInPreferredEditor(secondary, ["devin", "vscode", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "devin" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "devin" },
  });
});
