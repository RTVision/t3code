import type { EditorId } from "@t3tools/contracts/editor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useMessages, T, useGT, Var } from "gt-react";

import { useEditorDispatch } from "../editorPreferences";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function KeybindingsConfigWarning({
  message,
  environmentId,
  configPath,
  availableEditors,
}: {
  message: string;
  environmentId: EnvironmentId | null;
  configPath: string | null;
  availableEditors: readonly EditorId[];
}) {
  const m = useMessages();
  const gt = useGT();
  const { open: openInEditor, canOpen } = useEditorDispatch(environmentId, availableEditors);

  return (
    <>
      {message}
      <span className="mt-2 flex justify-end">
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpen || !configPath}
          onClick={async () => {
            if (!configPath) return;
            const result = await openInEditor(configPath);
            if (result._tag === "Success") return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Unable to open keybindings file`,
                description: thrownErrorMessage(error, m) ?? gt`Unknown error opening file.`,
              }),
            );
          }}
        >
          <T>
            Open <Var>keybindings.json</Var>
          </T>
        </Button>
      </span>
    </>
  );
}
