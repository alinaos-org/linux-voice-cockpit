import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { permitsGlobalShortcut } from "../src/browser-interactions.js";

function target(matched: boolean): EventTarget {
  return { closest: () => matched ? {} : null } as unknown as EventTarget;
}

test("global shortcuts yield to native interactive controls", () => {
  assert.equal(permitsGlobalShortcut(target(true)), false);
  assert.equal(permitsGlobalShortcut(target(false)), true);
  assert.equal(permitsGlobalShortcut(null), true);
});

test("cockpit markup exposes a session selector and compact layout", async () => {
  const html = await readFile(new URL("../../static/canary.html", import.meta.url), "utf8");
  const server = await readFile(new URL("../../src/canary-server.ts", import.meta.url), "utf8");
  assert.match(html, /<select id="session" disabled>/);
  assert.doesNotMatch(html, /<input id="session"/);
  assert.match(html, /@media \(max-width: 31rem\)/);
  assert.match(html, /id="interrupt" type="button" disabled/);
  assert.match(html, /id="reconnect" class="hidden" type="button"/);
  assert.match(server, /\["\/browser-interactions\.js"/);
});
