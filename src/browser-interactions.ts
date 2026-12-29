const GLOBAL_SHORTCUT_BLOCKERS = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "summary",
  "[contenteditable]",
  "[role='button']",
  "[role='link']",
].join(",");

/** Global voice shortcuts must not replace native keyboard activation. */
export function permitsGlobalShortcut(target: EventTarget | null): boolean {
  if (!target || typeof (target as { closest?: unknown }).closest !== "function") return true;
  return !(target as Element).closest(GLOBAL_SHORTCUT_BLOCKERS);
}

type HoldEvents = Pick<EventTarget, "addEventListener">;

export interface PushToTalkSurfaces {
  button: HoldEvents & {
    readonly disabled: boolean;
    setPointerCapture(pointerId: number): void;
  };
  document: HoldEvents & { readonly visibilityState: string };
  window: HoldEvents;
}

/**
 * Tracks what is physically holding push-to-talk and reports only the edges.
 *
 * The microphone must never outlive the hold. A key-up is honoured wherever focus has
 * moved since the key-down, and losing the window or tab releases everything, because
 * the browser never delivers the key-up that ends such a hold.
 */
export function bindPushToTalk(
  surfaces: PushToTalkSurfaces,
  onChange: (held: boolean) => void,
): { release(): void } {
  const { button, document, window } = surfaces;
  const holds = new Set<string>();

  const press = (source: string) => {
    holds.add(source);
    if (holds.size === 1) onChange(true);
  };
  const drop = (source: string) => {
    if (holds.delete(source) && holds.size === 0) onChange(false);
  };
  const release = () => {
    if (holds.size === 0) return;
    holds.clear();
    onChange(false);
  };

  button.addEventListener("pointerdown", (event) => {
    const { pointerId, button: pressed } = event as PointerEvent;
    if (button.disabled || pressed !== 0) return;
    button.setPointerCapture(pointerId);
    press("pointer");
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, () => drop("pointer"));
  }

  document.addEventListener("keydown", (event) => {
    const { code, repeat, target } = event as KeyboardEvent;
    if (button.disabled) return;
    const onButton = target === (button as unknown);
    const holdsKey = code === "Space"
      ? onButton || permitsGlobalShortcut(target)
      : code === "Enter" && onButton;
    if (!holdsKey) return;
    // Repeats too: otherwise a held Space scrolls the page.
    event.preventDefault();
    if (!repeat) press(code);
  });
  document.addEventListener("keyup", (event) => {
    const { code } = event as KeyboardEvent;
    if (!holds.has(code)) return;
    event.preventDefault();
    drop(code);
  });

  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") release();
  });

  return { release };
}
