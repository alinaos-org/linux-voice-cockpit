/**
 * Drives the built cockpit in a real browser: the shipped page and canary server, a
 * scripted Gateway, a synthetic microphone, and a loopback WebRTC peer standing in for
 * the Realtime provider. No account, provider or audio device is used.
 *
 * Run with `npm run test:browser`. Set CHROME_PATH to use a specific Chromium build.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import WebSocket, { WebSocketServer } from "ws";

const SESSIONS = ["agent:main:project:one", "agent:main:project:two"];
const VIEWPORTS = {
  laptop: { width: 1366, height: 768 },
  compact: { width: 360, height: 640 },
};

interface GatewayRequest { method: string; params: Record<string, unknown> }

let browser: Browser;
let gateway: WebSocketServer;
let gatewaySockets: Set<WebSocket>;
let requests: GatewayRequest[];
let server: ChildProcess;
let stateDirectory: string;
let origin: string;
let page: Page;
let provider: Page;
let problems: string[];

before(async () => {
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" }),
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      // Loopback peers cannot resolve each other's mDNS names on hosts without multicast.
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  });

  gatewaySockets = new Set();
  gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => gateway.once("listening", resolve));
  gateway.on("connection", serveGateway);

  stateDirectory = await mkdtemp(join(tmpdir(), "cockpit-browser-"));
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [
    fileURLToPath(new URL("../../src/canary-server.js", import.meta.url)),
  ], {
    env: {
      ...process.env,
      COCKPIT_HOST: "127.0.0.1",
      COCKPIT_PORT: String(port),
      COCKPIT_SESSION_KEYS: SESSIONS.join(","),
      COCKPIT_STATE_PATH: join(stateDirectory, "state.json"),
      OPENCLAW_GATEWAY_URL: `ws://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
      OPENCLAW_GATEWAY_TOKEN: "synthetic-test-token",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    server.once("exit", (code) => reject(new Error(`canary server exited with ${code}`)));
    server.stdout!.on("data", (chunk) => {
      if (String(chunk).includes("listening on")) resolve();
    });
  });
});

after(async () => {
  await browser?.close();
  server?.kill();
  for (const socket of gatewaySockets ?? []) socket.terminate();
  gateway?.close();
  if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  requests = [];
  problems = [];
  const context = await browser.newContext({ viewport: VIEWPORTS.laptop });
  provider = await context.newPage();
  page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`exception: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request failed: ${request.url()}`));
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()}: ${response.url()}`);
  });
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices;
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      (window as unknown as { microphone: MediaStream }).microphone = stream;
      return stream;
    };
  });
  await page.route("https://api.openai.com/v1/realtime/calls", async (route) => {
    const answer = await provider.evaluate(answerOffer, route.request().postData()!);
    await route.fulfill({
      status: 200,
      contentType: "application/sdp",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: answer,
    });
  });
  await page.goto(origin);
  await page.locator("#connection-state[data-state=connected]").waitFor();
});

afterEach(async () => {
  await page.context().close();
});

test("a chosen session connects with the microphone closed", async () => {
  assert.deepEqual(await page.locator("#session option").allTextContents(), SESSIONS);
  await page.selectOption("#session", SESSIONS[1]!);
  await connect();
  const create = requests.find((request) => request.method === "talk.client.create");
  assert.equal(create?.params.sessionKey, SESSIONS[1]);
  assert.equal(await microphoneOpen(), false);
  assert.deepEqual(problems, []);
});

test("every way of holding push-to-talk opens the microphone only while held", async () => {
  await connect();
  const talk = page.locator("#push-to-talk");

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.down("Space");
  await expectMicrophone(true, "Space held on the page");
  await page.keyboard.up("Space");
  await expectMicrophone(false, "Space released on the page");

  await talk.focus();
  for (const key of ["Space", "Enter"]) {
    await page.keyboard.down(key);
    await expectMicrophone(true, `${key} held on the button`);
    assert.equal(await talk.getAttribute("aria-pressed"), "true");
    await page.keyboard.up(key);
    await expectMicrophone(false, `${key} released on the button`);
  }

  await talk.hover();
  await page.mouse.down();
  await expectMicrophone(true, "mouse held");
  await page.mouse.move(2, 2);
  await page.mouse.up();
  await expectMicrophone(false, "mouse released outside the button");
  assert.deepEqual(problems, []);
});

test("the microphone closes when the hold cannot be seen to end", async () => {
  await connect();
  await page.locator("#push-to-talk").focus();

  await page.keyboard.down("Space");
  await expectMicrophone(true, "held");
  await page.locator("#mute").focus();
  await page.keyboard.up("Space");
  await expectMicrophone(false, "released after focus moved");
  assert.equal(await page.locator("#mute").getAttribute("aria-pressed"), "false");

  await page.locator("#push-to-talk").focus();
  await page.keyboard.down("Space");
  await expectMicrophone(true, "held again");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expectMicrophone(false, "window lost focus");
});

test("continuous mode, mute, steer and interrupt work from the keyboard", async () => {
  await connect();
  await page.locator("#mode-ptt").focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#mode-continuous").isChecked(), true);
  await expectMicrophone(true, "continuous mode");
  await page.locator("#mute").focus();
  await page.keyboard.press("Enter");
  await expectMicrophone(false, "muted");
  await page.keyboard.press("Space");
  await expectMicrophone(true, "unmuted");

  await page.locator("#steering-text").fill("Try the smaller fix");
  await page.keyboard.press("Enter");
  await waitUntil(() => requests.some((request) => request.method === "talk.client.steer"));
  assert.deepEqual(requests.at(-1)?.params, {
    sessionKey: SESSIONS[0], text: "Try the smaller fix", mode: "steer",
  });

  await providerSends({ type: "response.created" });
  await page.locator("#interrupt:enabled").waitFor();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Escape");
  await page.locator("#interrupt:disabled").waitFor();
  const sent = await provider.evaluate(() => (window as unknown as ProviderWindow).received);
  assert.ok(sent.some((event) => event.type === "response.cancel"));
  assert.deepEqual(problems, []);
});

test("transcript and streaming progress survive a lost Gateway and reconnect", async () => {
  await connect();
  await providerSends({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "user-1", transcript: "Check the build",
  });
  await providerSends({ type: "response.output_audio_transcript.delta", item_id: "a-1", delta: "Checking " });
  await providerSends({ type: "response.output_audio_transcript.delta", item_id: "a-1", delta: "now" });
  await providerSends({
    type: "response.function_call_arguments.done", item_id: "tool-1", call_id: "call-1",
    name: "openclaw_agent_consult", arguments: "{\"question\":\"build\"}",
  });
  await page.getByText("Task accepted by OpenClaw").waitFor();
  for (const text of ["Running", "Running tests", "Running tests: 12 of 30"]) {
    broadcast({ type: "event", event: "chat", payload: { runId: "run-1", state: "delta", message: text } });
  }
  await page.getByText("Running tests: 12 of 30").waitFor();
  assert.equal(await page.locator("#progress-list .progress-item:not(#progress-empty)").count(), 2);

  for (const socket of gatewaySockets) socket.terminate();
  await page.locator("#connection-state[data-state=disconnected]").waitFor();
  assert.match(await page.locator("#detail").innerText(), /Gateway connection lost/);
  assert.equal(await microphoneStopped(), true);

  await page.locator("#reconnect").click();
  await page.locator("#connection-state[data-state=connected]").waitFor();
  const messages = await page.locator("#transcript .message").allInnerTexts();
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /Check the build/);
  assert.match(messages[1]!, /Checking now/);
  assert.equal(await page.getByText("Running tests: 12 of 30").count(), 1);
  await connect();
  assert.deepEqual(problems, []);
});

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test(`nothing is clipped and every control is reachable by keyboard at ${name} size`, async () => {
    await page.setViewportSize(viewport);
    await connect();
    await providerSends({ type: "response.created" });
    await page.locator("#interrupt:enabled").waitFor();
    const clipped = await page.evaluate(() => {
      const faults: string[] = [];
      const top = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().top;
      if (top("#status-panel") > top("#push-to-talk")) faults.push("status is below the controls");
      if (document.documentElement.scrollWidth > innerWidth) faults.push("page scrolls sideways");
      for (const element of document.querySelectorAll<HTMLElement>("button, select, input, h1, h2, legend, #detail")) {
        const box = element.getBoundingClientRect();
        if (box.width === 0) continue;
        const label = element.id || element.textContent;
        if (box.left < 0 || box.right > innerWidth) faults.push(`${label} leaves the page`);
        if (element.matches("button") && element.scrollWidth > element.clientWidth) faults.push(`${label} is cut off`);
      }
      return faults;
    });
    assert.deepEqual(clipped, []);

    const reached = new Set<string>();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let index = 0; index < 20; index += 1) {
      await page.keyboard.press("Tab");
      reached.add(await page.evaluate(() => document.activeElement?.id ?? ""));
    }
    for (const id of ["mode-ptt", "push-to-talk", "mute", "interrupt", "stop", "steering-text", "steer"]) {
      assert.ok(reached.has(id), `${id} is not reachable with Tab`);
    }
    if (process.env.COCKPIT_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.COCKPIT_SCREENSHOTS, `${name}.png`), fullPage: true });
    }
    assert.deepEqual(problems, []);
  });
}

interface ProviderWindow {
  received: Array<Record<string, unknown>>;
  channel: RTCDataChannel;
}

/** Runs in the provider page: accept the cockpit's offer and answer with full candidates. */
async function answerOffer(offer: string): Promise<string> {
  const state = window as unknown as ProviderWindow;
  state.received = [];
  const peer = new RTCPeerConnection();
  peer.addEventListener("datachannel", ({ channel }) => {
    state.channel = channel;
    channel.addEventListener("message", ({ data }) => {
      const event = JSON.parse(String(data)) as Record<string, unknown>;
      state.received.push(event);
      if (event.type === "session.update") {
        channel.send(JSON.stringify({ type: "session.updated", session: event.session }));
      }
    });
  });
  await peer.setRemoteDescription({ type: "offer", sdp: offer });
  await peer.setLocalDescription(await peer.createAnswer());
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>((resolve) => {
      peer.addEventListener("icegatheringstatechange", () => {
        if (peer.iceGatheringState === "complete") resolve();
      });
    });
  }
  return peer.localDescription!.sdp;
}

async function connect(): Promise<void> {
  await page.locator("#start").click();
  await page.getByText("User transcription on").waitFor();
  await page.locator("#push-to-talk:enabled, #mode-continuous:checked").first().waitFor();
}

async function providerSends(event: Record<string, unknown>): Promise<void> {
  await provider.evaluate((raw) => {
    (window as unknown as ProviderWindow).channel.send(raw);
  }, JSON.stringify(event));
}

function microphoneOpen(): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { microphone: MediaStream }).microphone
    .getAudioTracks().some((track) => track.enabled && track.readyState === "live"));
}

function microphoneStopped(): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { microphone: MediaStream }).microphone
    .getAudioTracks().every((track) => track.readyState === "ended"));
}

async function expectMicrophone(open: boolean, when: string): Promise<void> {
  await waitUntil(async () => await microphoneOpen() === open, `microphone ${open ? "open" : "closed"}: ${when}`);
}

async function waitUntil(check: () => boolean | Promise<boolean>, what = "condition"): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function serveGateway(socket: WebSocket): void {
  gatewaySockets.add(socket);
  socket.once("close", () => gatewaySockets.delete(socket));
  socket.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "test" } }));
  socket.on("message", (raw) => {
    const { id, method, params } = JSON.parse(String(raw)) as GatewayRequest & { id: string };
    if (method !== "connect") requests.push({ method, params });
    socket.send(JSON.stringify({ type: "res", id, ok: true, payload: gatewayReply(method) }));
  });
}

function gatewayReply(method: string): unknown {
  switch (method) {
    case "connect":
      return {
        type: "hello-ok",
        protocol: 4,
        server: { version: "fixture", connId: "fixture-connection" },
        features: { methods: ["talk.catalog"], events: ["chat"] },
        snapshot: {},
        auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
        policy: { maxPayload: 1024, maxBufferedBytes: 2048, tickIntervalMs: 1000 },
      };
    case "talk.catalog":
      return { realtime: { ready: true, providers: [{ id: "openai", configured: true, transports: ["webrtc"] }] } };
    case "talk.client.create":
      return { provider: "openai", transport: "webrtc", clientSecret: "synthetic", model: "test-model", voice: "test-voice" };
    case "talk.client.toolCall":
      return { runId: "run-1" };
    default:
      return {};
  }
}

function broadcast(frame: unknown): void {
  for (const socket of gatewaySockets) socket.send(JSON.stringify(frame));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
