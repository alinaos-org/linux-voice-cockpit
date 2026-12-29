import assert from "node:assert/strict";
import { test } from "node:test";
import { bindPushToTalk } from "../src/browser-interactions.js";

class Surface extends EventTarget {
  disabled = false;
  visibilityState = "visible";
  captured: number[] = [];
  setPointerCapture(id: number): void { this.captured.push(id); }
}

/** Document-level events report the focused element as their target, as in a browser. */
function fire(surface: EventTarget, type: string, fields: Record<string, unknown> = {}): Event {
  const event = new Event(type, { cancelable: true });
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(event, name, { value });
  }
  surface.dispatchEvent(event);
  return event;
}

function setup() {
  const button = new Surface();
  const document = new Surface();
  const window = new Surface();
  const changes: boolean[] = [];
  const hold = bindPushToTalk({ button, document, window }, (held) => changes.push(held));
  const otherControl = { closest: () => ({}) };
  return { button, document, window, changes, hold, otherControl };
}

for (const code of ["Space", "Enter"]) {
  test(`${code} holds push-to-talk while its own button has focus`, () => {
    const { button, document, changes } = setup();
    assert.equal(fire(document, "keydown", { code, target: button }).defaultPrevented, true);
    fire(document, "keydown", { code, repeat: true, target: button });
    assert.deepEqual(changes, [true]);
    fire(document, "keyup", { code, target: button });
    assert.deepEqual(changes, [true, false]);
  });
}

test("Space holds from the page but not from another control", () => {
  const { document, changes, otherControl } = setup();
  assert.equal(fire(document, "keydown", { code: "Space", target: otherControl }).defaultPrevented, false);
  assert.deepEqual(changes, []);
  fire(document, "keydown", { code: "Space", target: null });
  assert.deepEqual(changes, [true]);
});

test("a key-up releases even after focus moved to another control", () => {
  const { document, changes, otherControl } = setup();
  fire(document, "keydown", { code: "Space", target: null });
  fire(document, "keyup", { code: "Space", target: otherControl });
  assert.deepEqual(changes, [true, false]);
});

test("losing the window releases, and a still-held key does not re-open the microphone", () => {
  const { document, window, changes } = setup();
  fire(document, "keydown", { code: "Space", target: null });
  fire(window, "blur");
  fire(document, "keydown", { code: "Space", repeat: true, target: null });
  assert.deepEqual(changes, [true, false]);
});

test("hiding the page releases", () => {
  const { document, changes } = setup();
  fire(document, "keydown", { code: "Space", target: null });
  document.visibilityState = "hidden";
  fire(document, "visibilitychange");
  assert.deepEqual(changes, [true, false]);
});

test("the pointer holds with its main button only, and either source keeps the hold", () => {
  const { button, document, changes } = setup();
  fire(button, "pointerdown", { pointerId: 1, button: 2 });
  assert.deepEqual(changes, []);
  fire(button, "pointerdown", { pointerId: 1, button: 0 });
  assert.deepEqual(button.captured, [1]);
  fire(document, "keydown", { code: "Space", target: null });
  fire(button, "pointerup");
  assert.deepEqual(changes, [true]);
  fire(document, "keyup", { code: "Space", target: null });
  assert.deepEqual(changes, [true, false]);
});

test("a disabled button ignores every source", () => {
  const { button, document, changes } = setup();
  button.disabled = true;
  fire(button, "pointerdown", { pointerId: 1, button: 0 });
  assert.equal(fire(document, "keydown", { code: "Space", target: null }).defaultPrevented, false);
  assert.deepEqual(changes, []);
});
