import { CockpitController } from "./cockpit-controller.js";
import type { TurnMarker } from "./desktop-audio-protocol.js";
import type {
  GatewayEvent,
  RealtimeChannel,
  RealtimeToolCall,
  ToolCallAccepted,
} from "./contracts.js";

interface ToolBuffer {
  name: string;
  callId: string;
  argumentsJson: string;
}

interface ChatPayload {
  runId?: string;
  state?: string;
  message?: unknown;
  errorMessage?: string;
}

export interface TranscriptUpdate {
  id: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  /** Delta events append to the existing item; completed events replace it. */
  append: boolean;
}

export interface TaskProgressUpdate {
  runId: string;
  state: string;
  text?: string;
}

export interface RealtimeEventObservers {
  onTranscript?(update: TranscriptUpdate): void;
  onProgress?(update: TaskProgressUpdate): void;
  onInterruptibleChange?(interruptible: boolean): void;
  onTranscriptionState?(state: "enabling" | "enabled" | "unavailable"): void;
}

export class RealtimeEventBridge {
  readonly #buffers = new Map<string, ToolBuffer>();
  readonly #pendingRuns = new Map<string, {
    callId: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  #unsubscribe: (() => void) | null = null;
  #markerId = 0;
  #speakingId: number | null = null;
  #responseActive = false;
  #remotePlaybackEventsSeen = false;
  #transcriptionRequested = false;
  #stopped = false;

  constructor(
    readonly cockpit: CockpitController,
    readonly channel: RealtimeChannel,
    /** Optional turn-marker sink for the desktop audio tap. */
    readonly onTurnMarker?: (marker: TurnMarker) => void,
    readonly observers: RealtimeEventObservers = {},
  ) {}

  start(): void {
    this.#stopped = false;
    this.#unsubscribe ??= this.cockpit.gateway.subscribe((event) => this.onGatewayEvent(event));
  }

  stop(): void {
    this.#stopped = true;
    // Close any open utterance first: a consumer that never receives speak.end or
    // speak.cancel stays mid-sentence forever.
    this.cancelSpeaking();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const pending of this.#pendingRuns.values()) {
      pending.reject(new Error("Voice session stopped"));
    }
    this.#pendingRuns.clear();
    this.#buffers.clear();
    this.setResponseActive(false);
    this.cockpit.setActiveTool(null, null);
  }

  get interruptible(): boolean {
    return this.#responseActive || this.#speakingId !== null;
  }

  /** Enable user-speech transcription and require the provider to acknowledge it. */
  enableInputTranscription(model = "gpt-4o-mini-transcribe"): void {
    this.#transcriptionRequested = true;
    this.observers.onTranscriptionState?.("enabling");
    try {
      this.channel.send({
        type: "session.update",
        session: {
          type: "realtime",
          audio: { input: { transcription: { model } } },
        },
      });
    } catch (error) {
      this.observers.onTranscriptionState?.("unavailable");
      throw error;
    }
  }

  async handle(raw: string | Record<string, unknown>): Promise<void> {
    const event = typeof raw === "string" ? this.parse(raw) : raw;
    if (!event || typeof event.type !== "string") return;

    switch (event.type) {
      case "session.created":
        this.cockpit.setPhase("listening");
        return;
      case "session.updated":
        if (this.#transcriptionRequested) {
          this.observers.onTranscriptionState?.(
            this.hasInputTranscription(event.session) ? "enabled" : "unavailable",
          );
        }
        this.cockpit.setPhase("listening");
        return;
      case "input_audio_buffer.speech_started":
        // The user talking over the assistant is the earliest reliable barge-in signal;
        // it precedes response.cancelled and the truncation event that follows it.
        this.cancelSpeaking();
        this.emitMarker("listen.start");
        this.cockpit.setPhase("listening");
        return;
      case "input_audio_buffer.speech_stopped":
        this.emitMarker("listen.stop");
        this.cockpit.setPhase("thinking");
        return;
      case "response.created":
        this.setResponseActive(true);
        this.cockpit.setPhase("thinking");
        return;
      case "output_audio_buffer.started":
        // WebRTC delivers model audio on the remote media track. These playback events
        // are the authoritative boundaries when present and align the tap with what the
        // user actually hears, including the peer connection's jitter-buffer tail.
        this.#remotePlaybackEventsSeen = true;
        this.setResponseActive(true);
        this.startSpeaking();
        this.cockpit.setPhase("speaking");
        return;
      case "output_audio_buffer.stopped":
        this.#remotePlaybackEventsSeen = true;
        this.endSpeaking();
        this.cockpit.setPhase("listening");
        return;
      case "output_audio_buffer.cleared":
        this.#remotePlaybackEventsSeen = true;
        this.cancelSpeaking();
        this.cockpit.setPhase("listening");
        return;
      case "response.output_audio.delta":
      case "response.audio.delta":
        // WebSocket-style providers carry audio as data events. Keep this as a fallback
        // for those transports; WebRTC normally uses output_audio_buffer.* above.
        this.setResponseActive(true);
        this.startSpeaking();
        this.cockpit.setPhase("speaking");
        return;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        this.setResponseActive(true);
        this.emitTranscript(event, "assistant", false, true);
        this.cockpit.setPhase("speaking");
        return;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done":
        this.emitTranscript(event, "assistant", true, false);
        return;
      case "conversation.item.input_audio_transcription.delta":
      case "input_audio_transcription.delta":
        this.emitTranscript(event, "user", false, true);
        return;
      case "conversation.item.input_audio_transcription.completed":
      case "input_audio_transcription.completed":
        this.emitTranscript(event, "user", true, false);
        return;
      case "response.done":
        this.setResponseActive(false);
        // In WebRTC this can arrive before the remote media tail finishes playing.
        // output_audio_buffer.stopped owns the close once playback events are observed.
        if (!this.#remotePlaybackEventsSeen) {
          this.endSpeaking();
          this.cockpit.setPhase("listening");
        }
        return;
      case "response.cancelled":
        this.setResponseActive(false);
        this.cancelSpeaking();
        this.cockpit.setPhase("listening");
        return;
      case "conversation.item.truncated":
        this.cancelSpeaking();
        return;
      case "response.function_call_arguments.delta":
        this.bufferDelta(event);
        return;
      case "response.function_call_arguments.done":
        await this.finishToolCall(event);
        return;
      case "error":
        this.cockpit.fail(this.errorMessage(event.error));
    }
  }

  async steer(text: string, mode: "auto" | "status" | "steer" | "cancel" = "auto"):
    Promise<unknown> {
    const sessionKey = this.requireSessionKey();
    return this.cockpit.gateway.request("talk.client.steer", { sessionKey, text, mode });
  }

  /** Stop an active assistant response/playback without cancelling OpenClaw work. */
  interrupt(): boolean {
    if (!this.interruptible) return false;
    if (this.#responseActive) this.channel.send({ type: "response.cancel" });
    if (this.#speakingId !== null) this.channel.send({ type: "output_audio_buffer.clear" });
    this.setResponseActive(false);
    this.cancelSpeaking();
    this.cockpit.setPhase("listening");
    return true;
  }

  /** Opens an utterance on the first audio delta of a response. Idempotent thereafter. */
  private startSpeaking(): void {
    if (this.#speakingId !== null) return;
    this.#speakingId = this.nextMarkerId();
    this.notifyInterruptible();
    this.emit({ type: "speak.start", id: this.#speakingId, t: Date.now() });
  }

  private endSpeaking(): void {
    const id = this.#speakingId;
    if (id === null) return;
    this.#speakingId = null;
    this.notifyInterruptible();
    this.emit({ type: "speak.end", id, t: Date.now() });
  }

  private cancelSpeaking(): void {
    const id = this.#speakingId;
    if (id === null) return;
    this.#speakingId = null;
    this.notifyInterruptible();
    this.emit({ type: "speak.cancel", id, t: Date.now() });
  }

  private setResponseActive(active: boolean): void {
    if (this.#responseActive === active) return;
    this.#responseActive = active;
    this.notifyInterruptible();
  }

  private notifyInterruptible(): void {
    this.observers.onInterruptibleChange?.(this.interruptible);
  }

  private emitMarker(type: "listen.start" | "listen.stop"): void {
    this.emit({ type, id: this.nextMarkerId(), t: Date.now() });
  }

  private emit(marker: TurnMarker): void {
    this.onTurnMarker?.(marker);
  }

  private nextMarkerId(): number {
    this.#markerId = (this.#markerId + 1) >>> 0 || 1;
    return this.#markerId;
  }

  private bufferDelta(event: Record<string, unknown>): void {
    const itemId = this.string(event.item_id) ?? "unknown";
    const current = this.#buffers.get(itemId) ?? {
      name: this.string(event.name) ?? "",
      callId: this.string(event.call_id) ?? "",
      argumentsJson: "",
    };
    current.name ||= this.string(event.name) ?? "";
    current.callId ||= this.string(event.call_id) ?? "";
    current.argumentsJson += this.string(event.delta) ?? "";
    this.#buffers.set(itemId, current);
  }

  private async finishToolCall(event: Record<string, unknown>): Promise<void> {
    const itemId = this.string(event.item_id) ?? "unknown";
    const buffered = this.#buffers.get(itemId);
    this.#buffers.delete(itemId);
    const tool: RealtimeToolCall = {
      itemId,
      callId: buffered?.callId || this.string(event.call_id) || "",
      name: buffered?.name || this.string(event.name) || "",
      argumentsJson: buffered?.argumentsJson || this.string(event.arguments) || "{}",
    };
    if (!tool.callId) return;

    if (tool.name === "openclaw_agent_control") {
      const args = this.jsonObject(tool.argumentsJson);
      const result = await this.steer(
        this.string(args.text) ?? "",
        (this.string(args.mode) as "auto" | "status" | "steer" | "cancel") ?? "auto",
      );
      this.submitToolResult(tool.callId, result);
      return;
    }
    if (tool.name !== "openclaw_agent_consult") {
      this.submitToolResult(tool.callId, { error: `Unsupported tool: ${tool.name}` });
      return;
    }

    try {
      const result = await this.consult(tool);
      this.submitToolResult(tool.callId, { result });
    } catch (error) {
      this.submitToolResult(tool.callId, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async consult(tool: RealtimeToolCall): Promise<unknown> {
    const sessionKey = this.requireSessionKey();
    const args = this.jsonObject(tool.argumentsJson);
    this.cockpit.setPhase("thinking");
    const accepted = await this.cockpit.gateway.request<ToolCallAccepted>(
      "talk.client.toolCall",
      { sessionKey, callId: tool.callId, name: tool.name, args },
    );
    if (this.#stopped) throw new Error("Voice session stopped");
    const runId = accepted.runId ?? accepted.idempotencyKey;
    if (!runId) throw new Error("OpenClaw did not return a run id");
    this.cockpit.setActiveTool(tool.callId, runId);
    this.observers.onProgress?.({ runId, state: "accepted", text: "Task accepted by OpenClaw" });

    return new Promise((resolve, reject) => {
      this.#pendingRuns.set(runId, { callId: tool.callId, resolve, reject });
    });
  }

  private onGatewayEvent(event: GatewayEvent): void {
    if (event.event !== "chat" || !event.payload || typeof event.payload !== "object") return;
    const payload = event.payload as ChatPayload;
    if (!payload.runId) return;
    const pending = this.#pendingRuns.get(payload.runId);
    if (!pending) return;

    const text = this.extractText(payload.message);
    this.observers.onProgress?.({
      runId: payload.runId,
      state: payload.state ?? "running",
      ...(typeof text === "string" && text ? { text } : {}),
    });

    if (payload.state === "final") {
      this.#pendingRuns.delete(payload.runId);
      this.cockpit.setActiveTool(null, null);
      pending.resolve(text);
    } else if (payload.state === "aborted" || payload.state === "error") {
      this.#pendingRuns.delete(payload.runId);
      this.cockpit.setActiveTool(null, null);
      pending.reject(new Error(payload.errorMessage ?? `OpenClaw run ${payload.state}`));
    }
  }

  private emitTranscript(
    event: Record<string, unknown>,
    role: TranscriptUpdate["role"],
    final: boolean,
    append: boolean,
  ): void {
    const text = this.string(final ? event.transcript : event.delta)
      ?? this.string(event.text)
      ?? "";
    if (!text) return;
    const id = this.string(event.item_id)
      ?? this.string(event.response_id)
      ?? `${role}-current`;
    this.observers.onTranscript?.({ id, role, text, final, append });
  }

  private submitToolResult(callId: string, output: unknown): void {
    // The call this result belongs to has ended, and its channel with it.
    if (this.#stopped) return;
    this.channel.send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(output),
      },
    });
    this.channel.send({ type: "response.create" });
  }

  private requireSessionKey(): string {
    if (!this.cockpit.state.sessionKey) throw new Error("No active OpenClaw session");
    return this.cockpit.state.sessionKey;
  }

  private parse(raw: string): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(raw);
      return value && typeof value === "object" ? value as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  private jsonObject(raw: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Realtime tool arguments must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }

  private string(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
  }

  private errorMessage(value: unknown): string {
    if (value && typeof value === "object" && "message" in value) {
      const message = (value as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
    return "Realtime provider error";
  }

  private hasInputTranscription(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const session = value as {
      input_audio_transcription?: unknown;
      audio?: { input?: { transcription?: unknown } };
    };
    return Boolean(session.input_audio_transcription ?? session.audio?.input?.transcription);
  }

  private extractText(message: unknown): unknown {
    if (typeof message === "string") return message;
    if (!message || typeof message !== "object") return message;
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content
        .map((item) => item && typeof item === "object" && "text" in item
          ? (item as { text?: unknown }).text
          : "")
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .join("\n");
    }
    return message;
  }
}
