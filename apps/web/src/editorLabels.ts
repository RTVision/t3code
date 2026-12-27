import { EDITORS, type EditorId } from "@t3tools/contracts/editor";

import { getLocalFileManagerName } from "~/lib/utils";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

const editorLabels = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

// Desktop uses the contract label to find Cursor.app and the Windows install directory.
export function editorDisplayName(editorId: EditorId, resolve: MessageResolver, shiftHeld = false) {
  if (editorId === "cursor" && !shiftHeld) return "Grok Build";
  return editorLabels.get(editorId) ?? resolve(msg({ context: "noun, a code editor app" })`Editor`);
}

export function editorLabelForPlatform(
  editorId: EditorId | "neovim",
  platform: string,
  resolve: MessageResolver = mSource,
  shiftHeld = false,
): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Neovim is a product name.
  if (editorId === "neovim") return "Neovim";
  if (editorId === "file-manager") {
    return getLocalFileManagerName(platform, resolve);
  }

  return editorDisplayName(editorId, resolve, shiftHeld);
}

export function openInEditorMenuLabel(
  editorId: EditorId | "neovim" | null,
  resolve: MessageResolver = mSource,
): string {
  if (editorId === "neovim") return resolve(msg`Open in ${{ editor: "Neovim (Terminal)" }}`);
  return editorId === null || editorId === "file-manager"
    ? resolve(msg("Open in editor"))
    : resolve(msg`Open in ${{ editor: editorDisplayName(editorId, resolve) }}`);
}
