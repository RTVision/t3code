import { useGT, T } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { STATIC_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { useClientSettings } from "../hooks/useSettings";
import { dispatchAppCommand } from "./commandBus";
import {
  advanceSequence,
  normalModePhase,
  EMPTY_SEQUENCE,
  parseSequence,
  resolveVimBindings,
  strokeFromEvent,
  type SequenceState,
  type VimBinding,
} from "./bindings";
import {
  dispatchVimAction,
  focusVimNormal,
  requestVimPaneFocus,
  cancelVimPaneFocus,
  getVimMode,
  setVimMode,
  useVimMode,
  vimPane,
  vimScope,
} from "./runtime";
const overlaySelector =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover-popup"], [role="listbox"], [data-keybinding-capture], [data-vim-search]';
const inputSelector = 'input, textarea, [contenteditable="true"]';
function visible(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth &&
    !element.closest("[inert]")
  );
}
function selectionPresent(): boolean {
  const element = document.activeElement;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
    return element.selectionStart !== element.selectionEnd;
  return Boolean(window.getSelection()?.toString());
}
function focusNeighbor(direction: string): void {
  const current = vimPane(document.activeElement);
  const panes = Array.from(document.querySelectorAll<HTMLElement>("[data-vim-pane]")).filter(
    visible,
  );
  const rect = current?.getBoundingClientRect();
  if (!rect) {
    focusVimNormal(panes[0]);
    return;
  }
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "left" || direction === "up" ? -1 : 1;
  const target = panes
    .filter((pane) => pane !== current)
    .map((pane) => {
      const candidate = pane.getBoundingClientRect();
      const dx = candidate.x + candidate.width / 2 - x;
      const dy = candidate.y + candidate.height / 2 - y;
      return { pane, ahead: (horizontal ? dx : dy) * sign, across: Math.abs(horizontal ? dy : dx) };
    })
    .filter(({ ahead }) => ahead > 1)
    .sort((a, b) => a.ahead + a.across * 2 - (b.ahead + b.across * 2))[0];
  if (target) focusVimNormal(target.pane);
}
/** One capture owner decides whether a stroke belongs to Vim or the focused input. */
export function VimNavigation({ isOnSettings }: { isOnSettings: boolean }) {
  const gt = useGT();
  const settings = useClientSettings((value) => value.vim);
  const mode = useVimMode();
  const bindings = resolveVimBindings(settings);
  const [pending, setPending] = useState("");
  const [guide, setGuide] = useState<readonly VimBinding[]>([]);
  const [help, setHelp] = useState(false);
  const sequence = useRef<SequenceState>(EMPTY_SEQUENCE);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const guideTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const config = useRef({ settings, bindings, isOnSettings, help });
  const [wasEnabled, setWasEnabled] = useState(settings.enabled);
  if (wasEnabled !== settings.enabled) {
    setWasEnabled(settings.enabled);
    if (!settings.enabled) {
      setPending("");
      setGuide([]);
    }
  }
  // Mirror current settings for document-level key handlers.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keyboard handlers read mutable configuration.
  useLayoutEffect(() => {
    config.current = { settings, bindings, isOnSettings, help };
    if (!settings.enabled) {
      sequence.current = EMPTY_SEQUENCE;
      clearTimeout(timeout.current);
      clearTimeout(guideTimeout.current);
      cancelVimPaneFocus();
    }
  }, [settings, bindings, isOnSettings, help]);
  // Install the capture-phase keyboard handlers for Vim navigation.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Global event listeners require lifecycle cleanup.
  useLayoutEffect(() => {
    const suppressedReleases = new Set<string>();
    const deferredNormal = new WeakSet<KeyboardEvent>();
    function bubbleKeydown(event: KeyboardEvent) {
      if (!deferredNormal.has(event) || event.defaultPrevented) return;
      consume(event);
      clear();
      setHelp(false);
      focusVimNormal(vimPane(event.target instanceof Element ? event.target : null));
    }
    function consume(event: KeyboardEvent) {
      suppressedReleases.add(event.code || event.key);
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function keyup(event: KeyboardEvent) {
      if (!suppressedReleases.delete(event.code || event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function reset() {
      suppressedReleases.clear();
      clear();
    }
    function clear() {
      cancelVimPaneFocus();
      sequence.current = EMPTY_SEQUENCE;
      clearTimeout(timeout.current);
      clearTimeout(guideTimeout.current);
    }
    function focus(event: FocusEvent) {
      if (!config.current.settings.enabled) return;
      clear();
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(overlaySelector)) return;
      if (target?.matches(inputSelector)) {
        setVimMode(vimScope(target) === "terminal" ? "terminal" : "insert");
      } else if (vimPane(target)) setVimMode("normal");
    }
    function keydown(event: KeyboardEvent) {
      const { settings, bindings, isOnSettings, help } = config.current;
      if (!settings.enabled) return;
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === "Process" ||
        event.key === "Dead" ||
        ["Control", "Shift", "Alt", "Meta"].includes(event.key)
      )
        return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      // The upstream find input lives in a shadow root, so document listeners see its host.
      // Let the widget own typing and Escape; Enter confirms the query into Vim Normal mode.
      if (
        event
          .composedPath()
          .some((node) => node instanceof Element && node.hasAttribute("data-diffs-search"))
      ) {
        clear();
        if (
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          consume(event);
          focusVimNormal(vimPane(target));
        }
        return;
      }
      if (target?.closest("[data-keybinding-capture]") || isOnSettings) {
        clear();
        return;
      }
      const pane = vimPane(target);
      const ownsInput = (element: HTMLElement) =>
        visible(element) &&
        !(
          element.getAttribute("role") === "dialog" &&
          pane?.dataset.vimPane === "diff" &&
          element.contains(pane)
        );
      const closestOverlay = target?.closest<HTMLElement>(overlaySelector);
      const overlay =
        (closestOverlay && ownsInput(closestOverlay) ? closestOverlay : null) ??
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover-popup"], [data-composer-command-drawer="true"], [data-slot="select-popup"], [data-slot="combobox-popup"]',
          ),
        ).find(ownsInput);
      if (overlay) {
        clear();
        // Picker navigation remains text-first. Let each widget own selection and dismissal.
        if (
          event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          (event.key === "n" || event.key === "p") &&
          target
        ) {
          event.preventDefault();
          event.stopImmediatePropagation();
          target.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: event.key === "n" ? "ArrowDown" : "ArrowUp",
              bubbles: true,
              cancelable: true,
            }),
          );
        }
        return;
      }
      const scope =
        vimScope(target ?? document.activeElement) === "other" &&
        (target === document.body || target === document.documentElement)
          ? vimScope(document.querySelector('[data-vim-pane="chat"]'))
          : vimScope(target ?? document.activeElement);
      if (scope === "other") return;
      const currentMode = getVimMode();
      const stroke = strokeFromEvent(event);
      const normalBinding = bindings.find((binding) => binding.command === "mode.normal");
      if (
        (sequence.current.strokes.length > 0 || sequence.current.count) &&
        normalBinding?.modes.includes(currentMode) &&
        normalBinding.keys.some((key) => parseSequence(key).join(" ") === stroke)
      ) {
        consume(event);
        clear();
        setHelp(false);
        return;
      }
      const result = advanceSequence(sequence.current, stroke, bindings, currentMode, scope);
      if (!result.consumed) return;
      if (result.command === "mode.normal") {
        if (stroke === "ctrl+c" && selectionPresent()) return;
        const phase = normalModePhase({
          mode: currentMode,
          editable: Boolean(target?.matches(inputSelector)),
          composer: Boolean(target?.closest('[data-testid="composer-editor"]')),
          help,
        });
        if (phase === "bubble") {
          deferredNormal.add(event);
          return;
        }
        if (phase === "pass") return;
      }
      consume(event);
      sequence.current = result.state;
      clearTimeout(timeout.current);
      clearTimeout(guideTimeout.current);
      setPending(result.state.count + result.state.strokes.join(" "));
      setGuide((current) => (current.length ? [] : current));
      if (result.command) {
        if (event.repeat && !/^(move\.|message\.|hunk\.)/.test(result.command)) return;
        clear();
        const command = result.command;
        if (command === "terminal.escape" || command === "mode.normal") {
          setHelp(false);
          focusVimNormal(vimPane(target));
          return;
        }
        if (command === "help") {
          setHelp((value) => !value);
          return;
        }
        if (command.startsWith("pane.") && command !== "pane.close") {
          focusNeighbor(command.slice(5));
          return;
        }
        if (dispatchVimAction({ command, scope, count: result.count ?? 1, event })) return;
        const appCommand =
          command === "threadPicker.open"
            ? "commandPalette.toggle"
            : command === "pane.close"
              ? scope === "terminal"
                ? "terminal.close"
                : "rightPanel.close"
              : command;
        const supported = STATIC_KEYBINDING_COMMANDS.find((entry) => entry === appCommand);
        if (supported) {
          const openingPane =
            command === "diff.toggle" ? "diff" : command === "sidebar.toggle" ? "sidebar" : null;
          if (
            openingPane &&
            !Array.from(
              document.querySelectorAll<HTMLElement>(`[data-vim-pane="${openingPane}"]`),
            ).some(visible)
          )
            requestVimPaneFocus(openingPane);
          dispatchAppCommand(supported, event);
        }
      } else {
        // Guided sequences wait for a choice. Expiring them while someone reads
        // the guide makes the next key run as an unrelated command.
        if (settings.guideEnabled && result.candidates?.length) {
          guideTimeout.current = setTimeout(
            () => setGuide(result.candidates ?? []),
            settings.guideDelayMs,
          );
        } else {
          timeout.current = setTimeout(clear, settings.sequenceTimeoutMs);
        }
      }
    }
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keydown", bubbleKeydown);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("pointerdown", reset, true);
    document.addEventListener("focusin", focus);
    window.addEventListener("blur", reset);
    return () => {
      cancelVimPaneFocus();
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keydown", bubbleKeydown);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("pointerdown", reset, true);
      document.removeEventListener("focusin", focus);
      window.removeEventListener("blur", reset);
      clearTimeout(timeout.current);
      clearTimeout(guideTimeout.current);
    };
  }, []);
  if (!settings.enabled) return null;
  const shown = help ? bindings : guide;
  return (
    <div
      className="relative shrink-0 border-t bg-popover px-3 py-1 text-xs text-popover-foreground"
      data-vim-status
    >
      <div aria-live="polite">
        <span className="font-mono uppercase">{mode}</span>
        {pending && <span className="ml-3 font-mono">{pending}</span>}
      </div>
      {shown.length > 0 && (
        <div
          className="absolute bottom-full left-0 z-50 max-h-[min(18rem,60dvh)] w-max max-w-full overflow-auto rounded-t border bg-popover p-3 shadow"
          aria-label={gt`Vim shortcuts`}
        >
          <p className="mb-2 text-muted-foreground">
            {help ? gt`Press Esc to close.` : gt`Choose a shortcut or press Esc to cancel.`}
          </p>
          {shown
            .filter((binding) => binding.keys.length > 0 && binding.modes.includes(mode))
            .map((binding) => (
              <div key={binding.command} className="flex justify-between gap-4 py-0.5">
                <kbd>{binding.keys.join(" / ")}</kbd>
                <span>{binding.label}</span>
              </div>
            ))}
          {help && (
            <button type="button" className="mt-2 underline" onClick={() => setHelp(false)}>
              <T>Close help</T>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
