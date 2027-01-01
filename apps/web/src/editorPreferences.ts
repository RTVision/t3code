import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EditorChoice, type EditorOpenTarget } from "@t3tools/contracts/terminalEditor";
import { EditorId, buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  editorTargetFromLegacy,
  editorWorkspace,
  guiEditorTarget,
  resolveEditorChoice,
} from "@t3tools/client-runtime/editor-choice";
import { mapAtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { useEditorPreference } from "./editorPreferenceStorage";
import { useEffect } from "react";
import { randomUUID } from "./lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";
import { readEnvironment } from "./state/environments";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import {
  openRemoteEditorUrl,
  useRemoteCapableEditors,
  useRemoteOpenResolution,
} from "./remoteOpen";
import { invalidateTerminalEditors, useTerminalEditor } from "./terminalEditors";
const NullableEditorId = Schema.NullOr(EditorId);
const NullableEditorChoice = Schema.NullOr(EditorChoice);
const LAST_EDITOR_KEY = "t3code:last-editor";
export class PreferredEditorEnvironmentRequiredError extends Schema.TaggedError<PreferredEditorEnvironmentRequiredError>()(
  "PreferredEditorEnvironmentRequiredError",
  { targetPath: Schema.String },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Cannot open ${{ targetPath: this.targetPath }} because no environment is selected.`,
    ];
  }
}
export class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    environmentName: Schema.String,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    // The variable stays `environmentId`: its name is part of the translation key.
    return [
      msg`No available editor can open ${{ targetPath: this.targetPath }} in environment ${{ environmentId: this.environmentName }}.`,
    ];
  }
}
export class EditorOpenError extends Schema.TaggedError<EditorOpenError>()("EditorOpenError", {
  message: Schema.String,
}) {}
export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [legacy] = useEditorPreference<EditorId | null, EditorId | null>(
    LAST_EDITOR_KEY,
    null,
    NullableEditorId,
  );
  const preferred =
    legacy !== null && availableEditors.includes(legacy) ? legacy : (availableEditors[0] ?? null);
  return [preferred] as const;
}

export function useEditorChoice(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
) {
  const terminal = useTerminalEditor(environmentId);
  const remote = useRemoteOpenResolution(environmentId);
  const remoteEditors = useRemoteCapableEditors();
  const effectiveEditors = remote.state.mode === "local-exec" ? availableEditors : remoteEditors;
  const [legacy] = useEditorPreference<EditorId | null, EditorId | null>(
    LAST_EDITOR_KEY,
    null,
    NullableEditorId,
  );
  const [fallback, setFallback] = useEditorPreference<EditorChoice | null, EditorChoice | null>(
    "t3code:editor-choice:v1",
    null,
    NullableEditorChoice,
  );
  const [routeKey, setRouteKey] = useEditorPreference(
    `t3code:editor-route:v1:${environmentId ?? "none"}`,
    "",
    Schema.String,
  );
  // Migrate the legacy editor preference once the new preference is available.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- This is a one-time persistence migration.
  useEffect(() => {
    if (!fallback && legacy) setFallback({ kind: "gui", editor: legacy });
  }, [fallback, legacy, setFallback]);
  const currentRouteKey = terminal.capability.preferenceKey || routeKey;
  // Adopt the environment capability route when it becomes known.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The route is synchronized from an external capability.
  useEffect(() => {
    if (terminal.capability.preferenceKey && routeKey !== terminal.capability.preferenceKey)
      setRouteKey(terminal.capability.preferenceKey);
  }, [terminal.capability.preferenceKey, routeKey, setRouteKey]);
  const [explicit, select] = useEditorPreference<EditorChoice | null, EditorChoice | null>(
    `t3code:editor-choice:v1:${environmentId ?? "none"}:${currentRouteKey}`,
    null,
    NullableEditorChoice,
  );
  const choice = resolveEditorChoice(explicit, fallback, legacy, effectiveEditors);
  return { choice, select, effectiveEditors, terminal, remote };
}
function editorOpenFailure(message: string) {
  return AsyncResult.failure(Cause.fail(new EditorOpenError({ message })));
}

export function useEditorDispatch(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  workspace?: string | null,
) {
  const state = useEditorChoice(environmentId, availableEditors);
  const openGui = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const { choice, terminal, remote } = state;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canOpenLocalEditor = useAtomValue(
    shellEnvironment.openInEditor.permissionAtom(environmentId),
  );
  const canOpen =
    environmentId !== null &&
    choice !== null &&
    (choice.kind === "terminal"
      ? canOperateTerminal
      : remote.isResolved &&
        remote.state.mode !== "remote-unavailable" &&
        (remote.state.mode !== "local-exec" || canOpenLocalEditor));
  const open = async (
    input: string | EditorOpenTarget,
    selected: EditorChoice | null = choice,
    { reveal = false } = {},
  ) => {
    const uri =
      typeof input === "string" && /^file:\/\//iu.test(input) ? parseFileUrlHref(input) : null;
    const { line, column } = uri ? splitFilePathPosition("", uri.hash) : {};
    const target = uri
      ? {
          kind: "file" as const,
          path: safeDecodeURIComponent(uri.path),
          ...(line === undefined ? {} : { line }),
          ...(column === undefined ? {} : { column }),
          columnEncoding: "utf-16" as const,
        }
      : typeof input === "string"
        ? editorTargetFromLegacy(input)
        : input;
    if (!environmentId)
      return AsyncResult.failure(
        Cause.fail(new PreferredEditorEnvironmentRequiredError({ targetPath: target.path })),
      );
    if (!selected)
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            environmentName: readEnvironment(environmentId)?.label.trim() || environmentId,
            targetPath: target.path,
            availableEditorIds: availableEditors,
          }),
        ),
      );
    const requiredScope =
      selected.kind === "terminal"
        ? AuthTerminalOperateScope
        : remote.state.mode === "local-exec"
          ? AuthOrchestrationOperateScope
          : null;
    if (requiredScope && !readEnvironmentScope(environmentId, requiredScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope,
            message: "This connection cannot open this editor on the environment.",
          }),
        ),
      );
    }
    try {
      if (selected.kind === "terminal") {
        const bridge = window.desktopBridge?.openTerminalEditor;
        if (!bridge)
          return editorOpenFailure(
            "Neovim (Terminal) requires a desktop app with terminal editor support.",
          );
        if (!terminal.connected || !terminal.connection)
          return editorOpenFailure("Connect this environment before opening Neovim.");
        const capability = await terminal.refresh();
        if (capability.state !== "available" && capability.state !== "check-on-open")
          return editorOpenFailure(capability.message);
        const result = await bridge({
          connection: terminal.connection,
          connectionGeneration: terminal.generation,
          requestId: randomUUID(),
          routeGeneration: capability.routeGeneration,
          editor: "neovim",
          workspacePath: editorWorkspace(target, workspace),
          target,
        });
        if (result.status === "failed") {
          invalidateTerminalEditors();
          return editorOpenFailure(result.message);
        }
        return AsyncResult.success("neovim" as const);
      }
      if (!remote.isResolved)
        return editorOpenFailure("The environment's editor route is still resolving.");
      if (remote.state.mode === "remote-unavailable")
        return editorOpenFailure("No SSH editor route is available for this environment.");
      if (remote.state.mode === "remote-links") {
        const url = buildRemoteOpenUrl({
          editor: selected.editor,
          ...remote.state.host,
          absolutePath: guiEditorTarget(target),
          isFile: target.kind === "file" && target.line === undefined,
        });
        if (!url || !(await openRemoteEditorUrl(url)))
          return editorOpenFailure("The desktop could not open this remote editor link.");
        return AsyncResult.success(selected.editor);
      }
      const position =
        typeof input === "string" && !uri
          ? undefined
          : target.kind === "file"
            ? {
                ...(target.line === undefined ? {} : { line: target.line }),
                ...(target.column === undefined ? {} : { column: target.column }),
              }
            : {};
      return mapAtomCommandResult(
        await openGui({
          environmentId,
          input: {
            cwd: position ? target.path : guiEditorTarget(target),
            ...(position ? { position } : {}),
            editor: selected.editor,
            ...(workspace && workspace !== target.path ? { projectRoot: workspace } : {}),
            ...(reveal && selected.editor === "file-manager" ? { reveal: true } : {}),
          },
        }),
        () => selected.editor,
      );
    } catch (error) {
      return AsyncResult.failure(
        Cause.fail(
          new EditorOpenError({
            message: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    }
  };
  return { ...state, open, canOpen };
}
export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  workspace?: string | null,
) {
  const { open } = useEditorDispatch(environmentId, availableEditors, workspace);
  return (targetPath: string, options?: { readonly exactPath?: boolean }) =>
    open(options?.exactPath ? { kind: "file", path: targetPath } : targetPath);
}
