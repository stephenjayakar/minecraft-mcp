// In-game Minecraft chat bridge for OMP.
//
// Connects to the local Fabric API MCP Server (http://127.0.0.1:8765/mcp),
// subscribes to `player.chat` events, polls for new messages, injects them
// into the active OMP session, and relays the assistant's reply back into
// Minecraft chat via `/tellraw`.
//
// Usage inside OMP:
//   /mc-chat on [prefix]   Start listening (omit prefix to accept all chat)
//   /mc-chat off           Stop listening and unsubscribe
//   /mc-chat status        Show bridge state
//   /mc-chat prefix <p|none>
//   /mc-chat say <text>    Send a message to Minecraft chat

const INSTALLED_KEY = Symbol.for("omp.mcChatBridge.installed");
const DEFAULT_MCP_URL = process.env.MC_MCP_URL || "http://127.0.0.1:8765/mcp";
const BASE_POLL_MS = 2500;
const BACKOFF_POLL_MS = 6000;
const MAX_REPLY_CHARS = 700;
const MAX_REPLY_LINES = 6;

type Ctx = {
  ui?: {
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
    setStatus?: (key: string, text: string | undefined) => void;
  };
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
};

type ChatEvent = {
  type: string;
  timestamp?: string;
  playerUuid?: string;
  name?: string;
  message?: string;
  chatType?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse a TOON scalar (either JSON-quoted string or bare token). */
function parseToonScalar(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === "string" ? parsed : String(parsed);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

/** Extract `subscription_id` from a TOON or JSON `events_subscribe` response. */
export function parseSubscriptionId(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (typeof obj.subscription_id === "string") return obj.subscription_id;
    } catch {
      // fall through to TOON parser
    }
  }
  const m = trimmed.match(/^subscription_id:\s*(.+)$/m);
  return m ? parseToonScalar(m[1]) : undefined;
}

/** Parse `events_poll` TOON (or JSON) output into ChatEvent[]. */
export function parsePolledChatEvents(text: string): ChatEvent[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj.events)) {
        return obj.events.map((e: any) => ({
          type: String(e?.type ?? ""),
          timestamp: e?.timestamp ? String(e.timestamp) : undefined,
          playerUuid: e?.payload?.player_uuid ? String(e.payload.player_uuid) : undefined,
          name: e?.payload?.name ? String(e.payload.name) : undefined,
          message: e?.payload?.message !== undefined ? String(e.payload.message) : undefined,
          chatType: e?.payload?.chat_type ? String(e.payload.chat_type) : undefined,
        }));
      }
    } catch {
      // fall through to TOON parser
    }
  }

  const events: ChatEvent[] = [];
  const lines = trimmed.split(/\r?\n/);
  let inEvents = false;
  let current: ChatEvent | undefined;

  for (const line of lines) {
    if (/^events\[\d+\]:/.test(line)) {
      inEvents = true;
      continue;
    }
    if (inEvents && line.length > 0 && !line.startsWith(" ")) {
      // Top-level field after `events[N]:` (e.g. `dropped_count: 0`)
      inEvents = false;
      continue;
    }
    if (!inEvents) continue;

    const itemMatch = line.match(/^\s+-\s+([a-zA-Z0-9_]+):\s*(.*)$/);
    if (itemMatch) {
      if (current) events.push(current);
      current = { type: "" };
      const [, key, val] = itemMatch;
      if (key === "type") current.type = parseToonScalar(val);
      else if (key === "timestamp") current.timestamp = parseToonScalar(val);
      continue;
    }

    if (!current) continue;
    const fieldMatch = line.match(/^\s+([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!fieldMatch) continue;
    const [, key, val] = fieldMatch;
    if (key === "payload" && val.trim() === "") continue;
    const parsed = parseToonScalar(val);
    if (key === "type") current.type = parsed;
    else if (key === "timestamp") current.timestamp = parsed;
    else if (key === "player_uuid") current.playerUuid = parsed;
    else if (key === "name") current.name = parsed;
    else if (key === "message") current.message = parsed;
    else if (key === "chat_type") current.chatType = parsed;
  }

  if (current) events.push(current);
  return events;
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let rpcSeq = 1;

async function callMcTool(
  url: string,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 5000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcSeq++,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: controller.signal,
    });

    const raw = await resp.text();
    if (!resp.ok) {
      throw new HttpStatusError(resp.status, `HTTP ${resp.status}: ${raw.slice(0, 200)}`);
    }

    // Handle either plain JSON or SSE (`data: {...}`)
    let jsonStr = raw.trim();
    if (!jsonStr.startsWith("{")) {
      const dataLine = jsonStr.split(/\r?\n/).find((l) => l.startsWith("data: "));
      if (dataLine) jsonStr = dataLine.slice(6);
    }

    const body = JSON.parse(jsonStr);
    if (body.error) {
      throw new Error(body.error.message || JSON.stringify(body.error));
    }
    const result = body.result;
    if (result?.isError) {
      const errText = result.content?.[0]?.text || "Tool returned error";
      throw new Error(errText);
    }
    const text = result?.content?.find((c: any) => c?.type === "text")?.text;
    return typeof text === "string" ? text : "";
  } finally {
    clearTimeout(timer);
  }
}

function formatForMinecraft(text: string): string[] {
  // Collapse fenced code blocks to a short placeholder so chat isn't flooded.
  const cleaned = text
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\r/g, "")
    .trim();

  if (!cleaned) return [];

  let truncated = cleaned;
  let wasTruncated = false;
  if (truncated.length > MAX_REPLY_CHARS) {
    truncated = truncated.slice(0, MAX_REPLY_CHARS).trimEnd();
    wasTruncated = true;
  }

  const lines = truncated
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > MAX_REPLY_LINES) {
    lines.length = MAX_REPLY_LINES;
    wasTruncated = true;
  }
  if (wasTruncated && lines.length > 0) {
    lines[lines.length - 1] += " ... (see omp)";
  }
  return lines;
}

async function sendMinecraftChat(
  url: string,
  text: string,
  color: string = "white",
  tag: string = "[OMP] ",
): Promise<void> {
  const lines = formatForMinecraft(text);
  for (let i = 0; i < lines.length; i++) {
    const components = [
      ...(i === 0 && tag ? [{ text: tag, color: "aqua", bold: true }] : [{ text: "  ", color: "gray" }]),
      { text: lines[i], color },
    ];
    const cmd = `tellraw @a ${JSON.stringify(components)}`;
    await callMcTool(url, "command_execute", { command: cmd }, 4000);
  }
}

function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    return msg.content
      .map((b) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("")
      .trim();
  }
  return "";
}

export default function mcChatExtension(pi: any) {
  if (INSTALLED_KEY in globalThis) return;
  Reflect.set(globalThis, INSTALLED_KEY, true);

  let enabled = false;
  let mcpUrl = DEFAULT_MCP_URL;
  let prefix = ""; // empty = listen to all plain chat messages
  let subscriptionId: string | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollInFlight = false;
  let currentPollMs = BASE_POLL_MS;
  let lastError: string | undefined;
  let awaitingReplyCount = 0;
  let lastCtx: Ctx | undefined;

  const notify = (ctx: Ctx | undefined, msg: string, type: "info" | "warning" | "error" = "info") => {
    ctx?.ui?.notify?.(msg, type);
  };

  const updateStatus = (ctx: Ctx | undefined) => {
    if (!ctx?.ui?.setStatus) return;
    if (!enabled) {
      ctx.ui.setStatus("mc-chat", undefined);
      return;
    }
    const tag = prefix ? `MC chat (${prefix})` : "MC chat";
    ctx.ui.setStatus("mc-chat", subscriptionId ? `${tag}: on` : `${tag}: reconnecting...`);
  };

  const stopTimer = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const scheduleNextPoll = () => {
    stopTimer();
    if (!enabled) return;
    pollTimer = setTimeout(() => {
      void pollOnce();
    }, currentPollMs);
  };

  const ensureSubscribed = async (): Promise<string> => {
    if (subscriptionId) return subscriptionId;
    const raw = await callMcTool(mcpUrl, "events_subscribe", {
      event_types: ["player.chat"],
      filters: { chat_type: "minecraft:chat" },
    });
    const id = parseSubscriptionId(raw);
    if (!id) {
      throw new Error(`Could not parse subscription_id from: ${raw.slice(0, 120)}`);
    }
    subscriptionId = id;
    lastError = undefined;
    updateStatus(lastCtx);
    return id;
  };

  const dispatchToAgent = (playerName: string, message: string) => {
    awaitingReplyCount += 1;
    const prompt = `[Minecraft chat from ${playerName}]: ${message}`;

    const isBusy = lastCtx?.isIdle?.() === false;
    if (typeof pi.sendUserMessage === "function") {
      void Promise.resolve(
        pi.sendUserMessage(prompt, isBusy ? { deliverAs: "followUp" } : undefined),
      ).catch(() => {
        awaitingReplyCount = Math.max(0, awaitingReplyCount - 1);
      });
    } else {
      void Promise.resolve(
        pi.sendMessage(
          { customType: "mc-chat", content: prompt, display: true },
          { triggerTurn: true, ...(isBusy ? { deliverAs: "followUp" } : {}) },
        ),
      ).catch(() => {
        awaitingReplyCount = Math.max(0, awaitingReplyCount - 1);
      });
    }
  };

  const pollOnce = async () => {
    if (!enabled || pollInFlight) return;
    pollInFlight = true;
    try {
      const subId = await ensureSubscribed();
      const raw = await callMcTool(mcpUrl, "events_poll", {
        subscription_id: subId,
        max: 50,
      });
      currentPollMs = BASE_POLL_MS;
      lastError = undefined;

      const events = parsePolledChatEvents(raw);
      for (const ev of events) {
        if (ev.type !== "player.chat") continue;
        if (ev.chatType && ev.chatType !== "minecraft:chat") continue;
        const msg = (ev.message ?? "").trim();
        if (!msg) continue;

        let body = msg;
        if (prefix) {
          if (!msg.toLowerCase().startsWith(prefix.toLowerCase())) continue;
          body = msg.slice(prefix.length).trim();
          if (!body) continue;
        }

        const sender = ev.name || "Player";
        // Quick in-game acknowledgement (best-effort)
        void sendMinecraftChat(mcpUrl, "Thinking...", "gray").catch(() => {});
        dispatchToAgent(sender, body);
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      lastError = msg;
      if (err instanceof HttpStatusError && err.status === 429) {
        currentPollMs = BACKOFF_POLL_MS;
      } else if (msg.includes("Unknown subscription_id")) {
        subscriptionId = undefined;
        updateStatus(lastCtx);
      } else {
        // Minecraft closed or unreachable — back off and retry
        subscriptionId = undefined;
        currentPollMs = BACKOFF_POLL_MS;
        updateStatus(lastCtx);
      }
    } finally {
      pollInFlight = false;
      scheduleNextPoll();
    }
  };

  const stopBridge = async (ctx?: Ctx) => {
    enabled = false;
    stopTimer();
    const oldSub = subscriptionId;
    subscriptionId = undefined;
    awaitingReplyCount = 0;
    updateStatus(ctx ?? lastCtx);
    if (oldSub) {
      await callMcTool(mcpUrl, "events_unsubscribe", { subscription_id: oldSub }, 2500).catch(() => {});
    }
  };

  pi.registerCommand("mc-chat", {
    description: "In-game Minecraft chat bridge: /mc-chat on [prefix] | off | status | prefix <p|none> | say <msg>",
    handler: async (rawArgs: string, ctx: Ctx) => {
      lastCtx = ctx;
      const args = (rawArgs ?? "").trim();
      const [subRaw = "status", ...rest] = args.split(/\s+/);
      const sub = subRaw.toLowerCase();
      const tail = rest.join(" ").trim();

      if (sub === "on" || sub === "start") {
        if (tail) prefix = tail === "none" ? "" : tail;
        if (enabled) {
          return notify(
            ctx,
            `MC chat bridge already running (${prefix ? `prefix: "${prefix}"` : "all chat"}).`,
          );
        }
        enabled = true;
        currentPollMs = BASE_POLL_MS;
        try {
          await ensureSubscribed();
          scheduleNextPoll();
          void sendMinecraftChat(
            mcpUrl,
            prefix
              ? `Connected! Start messages with "${prefix}" to talk to me.`
              : "Connected! Type in chat to talk to me.",
            "green",
          ).catch(() => {});
          return notify(
            ctx,
            `MC chat bridge ON (${prefix ? `prefix: "${prefix}"` : "listening to all chat"}). Poll: ${BASE_POLL_MS}ms.`,
          );
        } catch (err: any) {
          lastError = err?.message || String(err);
          scheduleNextPoll();
          return notify(
            ctx,
            `MC chat bridge ON, waiting for Minecraft at ${mcpUrl} (${lastError}).`,
            "warning",
          );
        }
      }

      if (sub === "off" || sub === "stop") {
        if (enabled) {
          void sendMinecraftChat(mcpUrl, "Disconnected.", "yellow").catch(() => {});
        }
        await stopBridge(ctx);
        return notify(ctx, "MC chat bridge OFF.");
      }

      if (sub === "prefix") {
        prefix = !tail || tail.toLowerCase() === "none" ? "" : tail;
        updateStatus(ctx);
        return notify(
          ctx,
          prefix ? `MC chat prefix set to "${prefix}".` : "MC chat prefix cleared (listening to all chat).",
        );
      }

      if (sub === "say") {
        if (!tail) return notify(ctx, "Usage: /mc-chat say <message>", "warning");
        try {
          await sendMinecraftChat(mcpUrl, tail, "white");
          return notify(ctx, `Sent to Minecraft chat: ${tail}`);
        } catch (err: any) {
          return notify(ctx, `Failed to send to Minecraft: ${err?.message || err}`, "error");
        }
      }

      // status (default)
      const lines = [
        `MC chat bridge: ${enabled ? "ON" : "OFF"}`,
        `Endpoint: ${mcpUrl}`,
        `Prefix: ${prefix ? `"${prefix}"` : "(none — all chat)"}`,
        `Subscription: ${subscriptionId ?? "(none)"}`,
      ];
      if (lastError) lines.push(`Last error: ${lastError}`);
      return notify(ctx, lines.join("\n"));
    },
  });

  pi.on("agent_end", (event: { messages?: unknown }, ctx: Ctx) => {
    lastCtx = ctx;
    if (!enabled || awaitingReplyCount <= 0) return;
    awaitingReplyCount = Math.max(0, awaitingReplyCount - 1);
    const text = lastAssistantText(event.messages);
    if (!text) return;
    void sendMinecraftChat(mcpUrl, text, "white").catch((err) => {
      lastError = err?.message || String(err);
    });
  });

  pi.on("session_shutdown", () => {
    void stopBridge();
  });
}
