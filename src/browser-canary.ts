import { AudioTap } from "./audio-tap.js";
import { permitsGlobalShortcut } from "./browser-interactions.js";
import { CockpitController } from "./cockpit-controller.js";
import {
  RealtimeEventBridge,
  type TaskProgressUpdate,
  type TranscriptUpdate,
} from "./realtime-event-bridge.js";
import { WebRtcTransport } from "./webrtc-transport.js";
import type { TurnMarker } from "./desktop-audio-protocol.js";
import type { BrowserConfiguration, CockpitState, GatewayClient, GatewayEvent } from "./contracts.js";

interface PendingLocalRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

type LocalConnectionState = "connecting" | "connected" | "disconnected";
type MicrophoneMode = "ptt" | "continuous";

const CONTROL_TIMEOUT_MS = 15_000;

class LocalGatewayProxy implements GatewayClient {
  readonly #pending = new Map<string, PendingLocalRequest>();
  readonly #listeners = new Set<(event: GatewayEvent) => void>();
  readonly #controlListeners = new Set<(action: "start" | "stop") => void>();
  readonly #connectionListeners = new Set<(state: LocalConnectionState, detail?: string) => void>();
  #socket: WebSocket | null = null;
  #ready: Promise<BrowserConfiguration>;
  #connectionState: LocalConnectionState = "connecting";

  constructor() {
    this.#ready = this.open();
  }

  get ready(): Promise<BrowserConfiguration> {
    return this.#ready;
  }

  reconnect(): Promise<BrowserConfiguration> {
    const previous = this.#socket;
    this.#socket = null;
    this.rejectPending(new Error("Local control connection is reconnecting"));
    if (previous && previous.readyState < WebSocket.CLOSING) {
      previous.close(1000, "browser reconnect");
    }
    this.#ready = this.open();
    return this.#ready;
  }

  private open(): Promise<BrowserConfiguration> {
    this.emitConnection("connecting");
    const socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/control`,
    );
    this.#socket = socket;
    return new Promise((resolve, reject) => {
      let settled = false;
      let disconnected = false;
      const reportDisconnected = (error: Error) => {
        if (disconnected || this.#socket !== socket) return;
        disconnected = true;
        this.emitConnection("disconnected", error.message);
      };
      const failReady = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        reject(error);
      };
      const readyTimer = setTimeout(() => {
        const error = new Error(`Local control WebSocket handshake timed out after ${CONTROL_TIMEOUT_MS}ms`);
        failReady(error);
        reportDisconnected(error);
        socket.close(1000, "handshake timeout");
      }, CONTROL_TIMEOUT_MS);
      socket.addEventListener("message", (event) => {
        if (this.#socket !== socket) return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          const error = new Error("Local control WebSocket returned an invalid response");
          failReady(error);
          reportDisconnected(error);
          socket.close(1002, "invalid control response");
          return;
        }
        if (frame.type === "ready") {
          settled = true;
          clearTimeout(readyTimer);
          this.emitConnection("connected");
          resolve(frame.configuration as unknown as BrowserConfiguration);
          return;
        }
        if (frame.type === "desktop-control" && (frame.action === "start" || frame.action === "stop")) {
          for (const listener of this.#controlListeners) listener(frame.action);
          return;
        }
        if (frame.type === "fatal") {
          const message = String(frame.error ?? "Local control proxy failed");
          const error = new Error(message);
          failReady(error);
          reportDisconnected(error);
          return;
        }
        if (frame.type === "event" && typeof frame.event === "string") {
          for (const listener of this.#listeners) {
            listener({ event: frame.event, payload: frame.payload });
          }
          return;
        }
        if (frame.type !== "response" || typeof frame.id !== "string") return;
        const pending = this.#pending.get(frame.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.#pending.delete(frame.id);
        if (frame.ok) pending.resolve(frame.payload);
        else pending.reject(new Error(String(frame.error ?? "Local control request failed")));
      });
      socket.addEventListener("error", () => {
        if (this.#socket !== socket) return;
        const error = new Error("Local control WebSocket connection failed");
        failReady(error);
        reportDisconnected(error);
      }, { once: true });
      socket.addEventListener("close", (event) => {
        if (this.#socket !== socket) return;
        const reason = event.reason ? `: ${event.reason}` : "";
        const error = new Error(`Local control WebSocket closed (${event.code})${reason}`);
        failReady(error);
        clearTimeout(readyTimer);
        this.#socket = null;
        if (!disconnected) {
          disconnected = true;
          this.emitConnection("disconnected", error.message);
        }
        this.rejectPending(error);
      });
    });
  }

  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    await this.ready;
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error("Local control connection is not open. Reconnect and try again.");
    }
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Local control request timed out: ${method}`));
      }, CONTROL_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onControl(listener: (action: "start" | "stop") => void): () => void {
    this.#controlListeners.add(listener);
    return () => this.#controlListeners.delete(listener);
  }

  onConnection(listener: (state: LocalConnectionState, detail?: string) => void): () => void {
    this.#connectionListeners.add(listener);
    listener(this.#connectionState);
    return () => this.#connectionListeners.delete(listener);
  }

  async publishState(state: Readonly<CockpitState>): Promise<void> {
    await this.ready;
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "state",
      state: {
        phase: state.phase,
        transport: state.transport,
        model: state.model,
        voice: state.voice,
        error: state.lastError,
        connectedAt: state.connectedAt,
        listeningAt: state.listeningAt,
      },
    }));
  }

  /**
   * Audio and turn markers share this one socket deliberately: WebSocket orders data
   * messages per connection regardless of type, so speak.end cannot overtake the last
   * audio frame of its utterance and clip the final word.
   */
  publishAudioFrame(frame: ArrayBuffer): void {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(frame);
  }

  publishTurnMarker(marker: TurnMarker): void {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(JSON.stringify({ type: "turn", marker }));
  }

  close(): void {
    const socket = this.#socket;
    this.#socket = null;
    socket?.close(1000, "page shutdown");
    this.rejectPending(new Error("Local control connection closed"));
  }

  private emitConnection(state: LocalConnectionState, detail?: string): void {
    this.#connectionState = state;
    for (const listener of this.#connectionListeners) listener(state, detail);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

const gateway = new LocalGatewayProxy();
const cockpit = new CockpitController(gateway);
const status = required<HTMLElement>("status");
const detail = required<HTMLElement>("detail");
const statusPanel = required<HTMLElement>("status-panel");
const connectionState = required<HTMLElement>("connection-state");
const session = required<HTMLSelectElement>("session");
const start = required<HTMLButtonElement>("start");
const stop = required<HTMLButtonElement>("stop");
const reconnect = required<HTMLButtonElement>("reconnect");
const steer = required<HTMLButtonElement>("steer");
const cancel = required<HTMLButtonElement>("cancel");
const interrupt = required<HTMLButtonElement>("interrupt");
const mute = required<HTMLButtonElement>("mute");
const pushToTalk = required<HTMLButtonElement>("push-to-talk");
const modePtt = required<HTMLInputElement>("mode-ptt");
const modeContinuous = required<HTMLInputElement>("mode-continuous");
const steeringForm = required<HTMLFormElement>("steering-form");
const steeringText = required<HTMLInputElement>("steering-text");
const transcript = required<HTMLElement>("transcript");
const transcriptEmpty = required<HTMLElement>("transcript-empty");
const transcriptStatus = required<HTMLElement>("transcript-status");
const progressList = required<HTMLOListElement>("progress-list");
const progressEmpty = required<HTMLElement>("progress-empty");
const progressCount = required<HTMLElement>("progress-count");
const shortcutAnnouncement = required<HTMLElement>("shortcut-announcement");
const audio = required<HTMLAudioElement>("remote-audio");

const audioTap = new AudioTap({ publish: (frame) => gateway.publishAudioFrame(frame) });
const transcriptItems = new Map<string, { element: HTMLElement; body: Text; text: string }>();
const seenProgress = new Set<string>();

let transport: WebRtcTransport | null = null;
let bridge: RealtimeEventBridge | null = null;
let configuration: BrowserConfiguration | null = null;
let gatewayConnected = false;
let startInFlight = false;
let pageClosing = false;
let replyInterruptible = false;
let microphoneMode: MicrophoneMode = "ptt";
let microphoneMuted = false;
let pushToTalkPressed = false;

function onTurnMarker(marker: TurnMarker): void {
  // Marker first, then arm. speak.start must reach the socket ahead of the utterance's
  // first audio frame, and arming is what starts producing those frames.
  gateway.publishTurnMarker(marker);
  if (marker.type === "speak.start") audioTap.arm(marker.id);
  else if (marker.type === "speak.end" || marker.type === "speak.cancel") audioTap.disarm();
}

cockpit.subscribe((state) => {
  status.textContent = state.phase;
  const stateDetail = [state.model, state.voice, state.activeRunId].filter(Boolean).join(" · ");
  detail.textContent = state.lastError
    ?? (stateDetail || (state.phase === "idle"
      ? "Choose a session and connect. Microphone permission is requested only after you start."
      : "Preparing the realtime voice session."));
  statusPanel.dataset.tone = state.phase === "error" ? "error" : "neutral";

  const sessionActive = state.phase !== "idle" && state.phase !== "error";
  start.disabled = startInFlight || sessionActive || !gatewayConnected
    || !configuration || !session.value;
  session.disabled = startInFlight || sessionActive;
  stop.disabled = !sessionActive && !startInFlight;
  steer.disabled = !sessionActive;
  cancel.disabled = !state.activeRunId;
  interrupt.disabled = !sessionActive || !replyInterruptible;
  mute.disabled = !sessionActive;
  pushToTalk.disabled = !sessionActive || microphoneMode !== "ptt";
  reconnect.classList.toggle("hidden", state.phase !== "error");
  applyMicrophoneState();
  void gateway.publishState(state).catch(() => {
    // The connection-state listener renders the actionable recovery path.
  });
});

void gateway.ready.then((next) => applyConfiguration(next)).catch(() => {
  // The connection-state listener presents the recovery action.
});

gateway.onConnection((state, connectionDetail) => {
  gatewayConnected = state === "connected";
  connectionState.dataset.state = state;
  connectionState.textContent = state === "connected"
    ? "Gateway connected"
    : state === "connecting" ? "Gateway connecting" : "Gateway disconnected";
  if (state === "disconnected" && !pageClosing) {
    cockpit.fail(connectionDetail ?? "Control connection lost. Reconnect to continue.");
    void teardown(false);
  }
});

start.addEventListener("click", () => void startVoice());
stop.addEventListener("click", () => void teardown());
reconnect.addEventListener("click", () => void reconnectGateway());

async function reconnectGateway(): Promise<void> {
  const selectedSession = session.value;
  connectionState.dataset.state = "connecting";
  connectionState.textContent = "Gateway reconnecting";
  reconnect.disabled = true;
  await teardown(false);
  try {
    const next = await gateway.reconnect();
    applyConfiguration(next, selectedSession);
    cockpit.stop();
    announce("Gateway reconnected; transcript and progress preserved");
  } catch (error) {
    cockpit.fail(error);
  } finally {
    reconnect.disabled = false;
  }
}
gateway.onControl((action) => {
  if (action === "start") void startVoice();
  else void teardown();
});

async function startVoice(): Promise<void> {
  if (startInFlight || (cockpit.state.phase !== "idle" && cockpit.state.phase !== "error")) return;
  startInFlight = true;
  await teardown();
  renderStatus("Preparing microphone", "Connecting to the local cockpit before requesting browser microphone access.");
  start.disabled = true;
  stop.disabled = false;
  try {
    const activeConfiguration = configuration ?? await gateway.ready;
    applyConfiguration(activeConfiguration, session.value);
    await connectVoice(activeConfiguration.realtime);
  } catch (error) {
    cockpit.fail(describeStartError(error));
    await teardown(false);
  } finally {
    startInFlight = false;
    const state = cockpit.state;
    start.disabled = !gatewayConnected || !configuration || !session.value
      || (state.phase !== "idle" && state.phase !== "error");
  }
}

async function connectVoice(preference: { model: string; voice: string }): Promise<void> {
  const launch = await cockpit.createVoiceSession(session.value, preference);
  let activeBridge!: RealtimeEventBridge;
  const nextTransport = new WebRtcTransport({
    onEvent: (raw) => activeBridge.handle(raw),
    onRemoteStream: (stream) => {
      audio.srcObject = stream;
      void audio.play().catch(() => {
        renderStatus("Playback paused", "Use any cockpit control once to allow browser audio playback.");
      });
      void audioTap.attach(stream).catch(() => {
        renderTaskNotice("Avatar audio unavailable", "Voice remains connected; only the desktop lip-sync feed is unavailable.");
      });
    },
    onConnectionState: (state) => {
      if (state === "connected") {
        cockpit.markConnected();
        cockpit.setPhase("listening");
      }
      if (state === "failed" || state === "disconnected") {
        cockpit.fail(`WebRTC ${state}. Reconnect the session to continue.`);
      }
    },
    onMicrophoneState: (state) => {
      if (state === "requesting") {
        renderStatus("Microphone permission", "Waiting for the browser permission prompt. Choose Allow to continue.");
      } else {
        renderStatus("Microphone ready", "Access granted. Establishing the secure realtime audio connection.");
      }
    },
    onDataChannelOpen: () => {
      try {
        activeBridge.enableInputTranscription();
      } catch (error) {
        cockpit.fail(error);
      }
    },
  });
  transport = nextTransport;
  applyMicrophoneState();
  activeBridge = new RealtimeEventBridge(cockpit, nextTransport, onTurnMarker, {
    onTranscript: renderTranscriptUpdate,
    onProgress: renderProgressUpdate,
    onInterruptibleChange: (interruptibleNow) => {
      replyInterruptible = interruptibleNow;
      const sessionActive = cockpit.state.phase !== "idle" && cockpit.state.phase !== "error";
      interrupt.disabled = !sessionActive || !replyInterruptible;
    },
    onTranscriptionState: renderTranscriptionState,
  });
  bridge = activeBridge;
  bridge.start();
  await nextTransport.connect(launch);
}

steeringForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = steeringText.value.trim();
  if (!text) {
    steeringText.focus();
    return;
  }
  void steerActiveWork(text);
});

async function steerActiveWork(text: string): Promise<void> {
  steer.disabled = true;
  try {
    await bridge?.steer(text, "steer");
    renderTaskNotice("Steering sent", text);
  } catch (error) {
    cockpit.fail(error);
  } finally {
    steer.disabled = cockpit.state.phase === "idle" || cockpit.state.phase === "error";
  }
}

cancel.addEventListener("click", async () => {
  try {
    await bridge?.steer("Cancel the active work", "cancel");
    renderTaskNotice("Cancellation requested", "Waiting for OpenClaw to stop the active task.");
  } catch (error) {
    cockpit.fail(error);
  }
});

interrupt.addEventListener("click", interruptReply);
function interruptReply(): void {
  if (!bridge || interrupt.disabled) return;
  try {
    if (bridge.interrupt()) announce("Assistant reply interrupted");
  } catch (error) {
    cockpit.fail(error);
  }
}

mute.addEventListener("click", toggleMute);
function toggleMute(): void {
  if (mute.disabled) return;
  microphoneMuted = !microphoneMuted;
  applyMicrophoneState();
  announce(microphoneMuted ? "Microphone muted" : "Microphone unmuted");
}

modePtt.addEventListener("change", updateMicrophoneMode);
modeContinuous.addEventListener("change", updateMicrophoneMode);
function updateMicrophoneMode(): void {
  microphoneMode = modeContinuous.checked ? "continuous" : "ptt";
  pushToTalkPressed = false;
  applyMicrophoneState();
  announce(microphoneMode === "continuous" ? "Continuous microphone mode" : "Push to talk mode");
}

pushToTalk.addEventListener("pointerdown", (event) => {
  if (pushToTalk.disabled) return;
  pushToTalk.setPointerCapture(event.pointerId);
  setPushToTalk(true);
});
pushToTalk.addEventListener("pointerup", () => setPushToTalk(false));
pushToTalk.addEventListener("pointercancel", () => setPushToTalk(false));
pushToTalk.addEventListener("lostpointercapture", () => setPushToTalk(false));

document.addEventListener("keydown", (event) => {
  if (!permitsGlobalShortcut(event.target)) return;
  if (event.code === "Space" && !event.repeat) {
    event.preventDefault();
    setPushToTalk(true);
  } else if (event.key.toLowerCase() === "m" && !event.repeat) {
    event.preventDefault();
    toggleMute();
  } else if (event.key === "Escape" && !event.repeat) {
    event.preventDefault();
    interruptReply();
  }
});
document.addEventListener("keyup", (event) => {
  if (event.code !== "Space" || !permitsGlobalShortcut(event.target)) return;
  event.preventDefault();
  setPushToTalk(false);
});

function setPushToTalk(pressed: boolean): void {
  if (pushToTalk.disabled || microphoneMode !== "ptt" || microphoneMuted) pressed = false;
  if (pushToTalkPressed === pressed) return;
  pushToTalkPressed = pressed;
  applyMicrophoneState();
}

function applyMicrophoneState(): void {
  const sessionActive = cockpit.state.phase !== "idle" && cockpit.state.phase !== "error";
  const enabled = sessionActive
    && !microphoneMuted
    && (microphoneMode === "continuous" || pushToTalkPressed);
  transport?.setMicrophoneEnabled(enabled);
  pushToTalk.setAttribute("aria-pressed", String(pushToTalkPressed));
  pushToTalk.textContent = pushToTalkPressed ? "Listening — release to send" : "Hold to talk (Space)";
  mute.setAttribute("aria-pressed", String(microphoneMuted));
  mute.textContent = microphoneMuted ? "Unmute microphone" : "Mute microphone";
}

window.addEventListener("pagehide", () => {
  pageClosing = true;
  void teardown().finally(() => gateway.close());
}, { once: true });

async function teardown(reset = true): Promise<void> {
  pushToTalkPressed = false;
  replyInterruptible = false;
  interrupt.disabled = true;
  // stop() first: it emits speak.cancel for an open utterance, and that marker has to go
  // out while the tap and socket are still live.
  bridge?.stop();
  bridge = null;
  await audioTap.detach();
  transport?.close();
  transport = null;
  audio.pause();
  audio.srcObject = null;
  if (reset) cockpit.stop();
  applyMicrophoneState();
}

function renderTranscriptUpdate(update: TranscriptUpdate): void {
  transcriptEmpty.classList.add("hidden");
  let item = transcriptItems.get(update.id);
  if (!item) {
    const element = document.createElement("article");
    element.className = "message";
    element.dataset.role = update.role;
    element.dataset.final = String(update.final);
    const label = document.createElement("span");
    label.className = "message-label";
    label.textContent = update.role === "user" ? "You" : "ALINA";
    const body = document.createTextNode("");
    element.append(label, body);
    transcript.append(element);
    item = { element, body, text: "" };
    transcriptItems.set(update.id, item);
  }
  item.text = update.append ? item.text + update.text : update.text;
  item.body.data = item.text;
  item.element.dataset.final = String(update.final);
  transcriptStatus.textContent = update.final ? "Transcript updated" : "Transcribing…";
  transcript.scrollTop = transcript.scrollHeight;
}

function renderProgressUpdate(update: TaskProgressUpdate): void {
  const key = `${update.runId}:${update.state}:${update.text ?? ""}`;
  if (seenProgress.has(key)) return;
  seenProgress.add(key);
  progressEmpty.classList.add("hidden");
  const item = document.createElement("li");
  item.className = "progress-item";
  const icon = document.createElement("span");
  icon.className = "progress-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = update.state === "error" || update.state === "aborted" ? "!" : update.state === "final" ? "✓" : "●";
  const copy = document.createElement("span");
  copy.className = "progress-copy";
  const title = document.createElement("strong");
  title.textContent = update.state;
  copy.append(title, document.createTextNode(update.text ?? `Run ${update.runId}`));
  item.append(icon, copy);
  progressList.prepend(item);
  while (progressList.children.length > 8) progressList.lastElementChild?.remove();
  progressCount.textContent = update.state === "final" ? "Complete" : update.state;
}

function renderTaskNotice(titleText: string, text: string): void {
  renderProgressUpdate({
    runId: `local-${Date.now()}`,
    state: titleText,
    text,
  });
}

function renderTranscriptionState(state: "enabling" | "enabled" | "unavailable"): void {
  transcriptStatus.dataset.state = state;
  transcriptStatus.textContent = state === "enabled"
    ? "User transcription on"
    : state === "enabling"
      ? "Enabling user transcription…"
      : "User transcription unavailable — check Realtime configuration";
}

function applyConfiguration(next: BrowserConfiguration, preferredSession?: string): void {
  configuration = next;
  session.replaceChildren();
  for (const available of next.sessions) {
    const option = document.createElement("option");
    option.value = available.key;
    option.textContent = available.label;
    session.append(option);
  }
  if (preferredSession && next.sessions.some(({ key }) => key === preferredSession)) {
    session.value = preferredSession;
  }
  const state = cockpit.state;
  const sessionActive = state.phase !== "idle" && state.phase !== "error";
  start.disabled = startInFlight || sessionActive || !gatewayConnected || !session.value;
}

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

function renderStatus(label: string, message: string): void {
  status.textContent = label;
  detail.textContent = message;
  statusPanel.dataset.tone = "neutral";
}

function announce(message: string): void {
  shortcutAnnouncement.textContent = "";
  requestAnimationFrame(() => {
    shortcutAnnouncement.textContent = message;
  });
}

function describeStartError(error: unknown): Error {
  if (!(error instanceof DOMException)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  switch (error.name) {
    case "NotAllowedError":
      return new Error("Microphone access was denied. Allow microphone access for 127.0.0.1 in browser site settings, then reconnect.");
    case "NotFoundError":
      return new Error("No microphone was found. Connect or enable an input device, then reconnect.");
    case "NotReadableError":
      return new Error("The microphone is busy or unavailable. Close other audio capture apps, then reconnect.");
    case "SecurityError":
      return new Error("The browser blocked microphone access. Open the cockpit directly at http://127.0.0.1:4280.");
    case "OverconstrainedError":
      return new Error("The selected microphone cannot satisfy the requested audio settings.");
    default:
      return new Error(`Microphone request failed (${error.name}): ${error.message}`);
  }
}
