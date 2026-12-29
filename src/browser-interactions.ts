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
