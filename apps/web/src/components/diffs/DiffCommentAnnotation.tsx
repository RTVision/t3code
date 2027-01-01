import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { MessageCircle, Pencil, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "~/components/pullRequest/PullRequestMarkdownTextarea";
import {
  SpeechTextField,
  TextFieldDictationCover,
  TextFieldSpeechControls,
  type TextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { reviewCommentRangeText } from "~/lib/composerContextRecords";
import { isMacPlatform } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";

import { isCommentCancelShortcut, isCommentSubmitShortcut } from "./commentSubmitShortcut";

interface DiffCommentSecondaryAction {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly allowEmpty?: boolean;
  readonly onAction: (text: string) => void;
}

interface DiffCommentAnnotationProps {
  /** With an environment, the draft can be dictated; its project supplies vocabulary. */
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  ownerKey?: string;
  kind: "draft" | "comment";
  rangeLabel: string;
  text: string;
  onTextChange?: (text: string) => void;
  onCancel: () => void;
  onComment: (text: string) => void;
  onDelete?: () => void;
  /** Lets a saved comment reopen in the composer; called with the trimmed replacement text. */
  onEdit?: (text: string) => void;
  placeholder?: string;
  submitLabel?: string;
  /** What `onComment` adds the text to; named in the shortcut hint. */
  submitTarget?: "draft" | "review";
  pending?: boolean;
  secondaryAction?: DiffCommentSecondaryAction;
  focusOnMount?: boolean;
  /** Set only for pull request comments, where `@` completes the repository's users. */
  completionScope?: PullRequestCompletionScope | null;
}

export function DiffCommentAnnotation({
  environmentId,
  projectId,
  ownerKey,
  kind,
  rangeLabel,
  text,
  onTextChange,
  onCancel,
  onComment,
  onDelete,
  onEdit,
  placeholder,
  submitLabel,
  submitTarget = "draft",
  pending = false,
  secondaryAction,
  focusOnMount = true,
  completionScope = null,
}: DiffCommentAnnotationProps) {
  const gt = useGT();
  const messages = useMessages();
  const [localDraftText, setLocalDraftText] = useState("");
  // Non-null while a saved comment is being edited; holds the unsaved replacement text.
  const [editText, setEditText] = useState<string | null>(null);
  const editing = kind === "comment" && editText !== null;
  const displayedText = editing
    ? editText
    : kind === "draft" && !onTextChange
      ? localDraftText
      : text;
  const trimmedText = displayedText.trim();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const shouldFocus = editing || (kind === "draft" && focusOnMount);
  const initializedTextarea = useRef<HTMLTextAreaElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the draft textarea on the next animation frame after mount
  useLayoutEffect(() => {
    if (!shouldFocus) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [shouldFocus]);

  if (kind === "comment" && !editing) {
    return (
      <div
        data-diff-comment-annotation
        className="group/comment flex min-w-0 items-start gap-2.5 border-s-2 border-primary/55 bg-primary/[0.045] px-3 py-2.5 font-sans text-foreground selection:bg-primary selection:text-primary-foreground"
        contentEditable={false}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <MessageCircle className="size-3.5 h-5 shrink-0 text-primary/70" aria-hidden="true" />
        <p
          className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap text-sm leading-5"
          dir={markdownProseDirection(displayedText)}
        >
          {displayedText}
        </p>
        {onEdit || onDelete ? (
          <span className="-my-1 -mr-1 flex shrink-0 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 max-sm:opacity-100">
            {onEdit ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Edit comment`}
                onClick={() => setEditText(text)}
              >
                <Pencil className="size-3" />
              </Button>
            ) : null}
            {onDelete ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Delete comment`}
                onClick={onDelete}
              >
                <Trash2 className="size-3" />
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
    );
  }

  const cancel = editing ? () => setEditText(null) : onCancel;
  const saveComment = (value: string) => {
    if (!editing) {
      onComment(value);
      return;
    }
    setEditText(null);
    if (value !== text) onEdit?.(value);
  };

  const submit = (
    speech: TextFieldSpeech | undefined,
    action: (text: string) => void,
    allowEmpty = false,
  ) => {
    const finish = (value: string) => {
      if (!pending && (allowEmpty || value.trim())) action(value.trim());
    };
    if (speech) speech.submitAfterDictation(finish);
    else finish(displayedText);
  };

  const shortcut = `${isMacPlatform(navigator.platform) ? "⌘" : "Ctrl"} + Enter`;

  // Pierre hides native carets and selection; textarea comments need their own visible feedback.
  const renderDraft = (speech?: TextFieldSpeech) => (
    <div
      data-diff-comment-annotation
      className="px-3 py-2 font-sans text-foreground caret-foreground selection:bg-primary selection:text-primary-foreground"
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!isCommentCancelShortcut(event)) return;
        if (speech && speech.state.phase !== "idle") speech.cancel();
        else cancel();
      }}
    >
      <TextFieldDictationCover speech={speech}>
        <PullRequestMarkdownTextarea
          ref={textareaRef}
          completionScope={completionScope}
          readOnly={speech?.freezesEditor}
          autoFocus={shouldFocus}
          size="sm"
          value={displayedText}
          dir={markdownProseDirection(displayedText)}
          placeholder={placeholder ?? gt`Add a comment…`}
          aria-label={gt`Comment on lines ${{ rangeLabel: reviewCommentRangeText(rangeLabel, messages) }}`}
          onValueChange={editing ? setEditText : (onTextChange ?? setLocalDraftText)}
          onFocus={(event) => {
            if (initializedTextarea.current === event.currentTarget) return;
            initializedTextarea.current = event.currentTarget;
            const end = event.currentTarget.value.length;
            event.currentTarget.setSelectionRange(end, end);
          }}
          onKeyDown={(event) => {
            // Unclaimed, an IME Escape would close the right panel sheet or leave the pull requests page.
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              event.stopPropagation();
              return;
            }
            if (isCommentSubmitShortcut(event)) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) submit(speech, saveComment);
            }
          }}
        />
      </TextFieldDictationCover>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span className="mr-auto text-3xs text-muted-foreground/70">
          {editing ? (
            <T>⌘/Ctrl Enter to save</T>
          ) : submitTarget === "review" ? (
            gt`${{ shortcut }} to add to review`
          ) : (
            gt`${{ shortcut }} to add to draft`
          )}
        </span>
        {speech ? <TextFieldSpeechControls speech={speech} disabled={pending} /> : null}
        <Button variant="ghost-muted" size="xs" onClick={cancel}>
          <T>Cancel</T>
        </Button>
        {secondaryAction && !editing ? (
          <Button
            size="xs"
            variant="outline"
            disabled={
              speech?.preparing ||
              pending ||
              (!speech?.blocksSubmission && !secondaryAction.allowEmpty && !trimmedText)
            }
            onClick={() => submit(speech, secondaryAction.onAction, secondaryAction.allowEmpty)}
          >
            {secondaryAction.icon}
            {secondaryAction.label}
          </Button>
        ) : null}
        <Button
          size="xs"
          disabled={speech?.preparing || pending || (!speech?.blocksSubmission && !trimmedText)}
          onClick={() => submit(speech, saveComment)}
        >
          {editing ? gt`Save` : (submitLabel ?? gt({ context: "verb, submit button" })`Comment`)}
        </Button>
      </div>
    </div>
  );

  return environmentId ? (
    <SpeechTextField
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey ?? rangeLabel}
      text={displayedText}
      textareaRef={textareaRef}
      onTextChange={editing ? setEditText : (onTextChange ?? setLocalDraftText)}
      disabled={pending}
    >
      {renderDraft}
    </SpeechTextField>
  ) : (
    renderDraft()
  );
}
