import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { CloudApiError } from "./cloud-client.ts";

/** OpenAI chat-completions message, the format DeepSeek, OpenRouter, Ollama and LM Studio all accept. */
export interface AgentMessage {
  role: "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: { google: { thought_signature: string } } }[];
  tool_call_id?: string;
  /** Images the user attached, as data URLs. The model receives them as image parts. */
  images?: string[];
}

/** A message as the model receives it: a user message with images carries content parts. */
export type AgentWireMessage = Omit<AgentMessage, "content" | "images"> & {
  content: string | null | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];
};

export type AgentStatus = "idle" | "running" | "paused" | "error";

export interface AgentConversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: AgentStatus;
  /** "credits": AliasMode credits ran out; the run continues after a top-up. */
  pauseReason?: "credits";
  error?: string;
  /** Spent AliasMode credits in micro-USD (1,000,000 = $1). Own models cost nothing here. */
  billedMicro: number;
  messages: AgentMessage[];
}

export type AgentConversationSummary = Omit<AgentConversation, "messages">;

export type AgentProviderKind = "openai" | "gemini" | "anthropic" | "custom";

export interface AgentProviderView {
  id: string;
  kind: AgentProviderKind;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  speechModel: string;
}

export interface AgentSettingsView {
  source: "aliasmode" | "own";
  providers: AgentProviderView[];
  activeProviderId: string | null;
}

type AgentProvider = Omit<AgentProviderView, "hasKey"> & { apiKey?: string };
type AgentSettings = Omit<AgentSettingsView, "providers"> & { providers: AgentProvider[] };
type ModelConnection = Pick<AgentProvider, "baseUrl" | "model" | "apiKey">;

const providerUrls = {
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  anthropic: "https://api.anthropic.com/v1",
  custom: "",
};

function providerView(p: AgentProvider): AgentProviderView {
  return { id: p.id, kind: p.kind, name: p.name, baseUrl: p.baseUrl, model: p.model, speechModel: p.speechModel, hasKey: !!p.apiKey };
}

function providerUrl(input: unknown): URL | undefined {
  const url = typeof input === "string" && URL.canParse(input) ? new URL(input) : undefined;
  return url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !/[?#]/.test(url.href) ? url : undefined;
}

function isProviderKind(value: unknown): value is AgentProviderKind {
  return typeof value === "string" && Object.hasOwn(providerUrls, value);
}

function storedProvider(raw: unknown): AgentProvider | undefined {
  if (!raw || typeof raw !== "object") return;
  const p = raw as Record<string, unknown>;
  if (!isProviderKind(p.kind) || typeof p.id !== "string" || !p.id || typeof p.name !== "string" ||
      typeof p.baseUrl !== "string" || typeof p.model !== "string" || typeof p.speechModel !== "string" ||
      (p.apiKey !== undefined && typeof p.apiKey !== "string")) return;
  const baseUrl = providerUrl(p.baseUrl)?.href.replace(/\/+$/, "") ?? "";
  return { id: p.id, name: p.name, model: p.model, speechModel: p.speechModel, baseUrl,
    kind: baseUrl === providerUrls[p.kind] ? p.kind : "custom", ...(p.apiKey ? { apiKey: p.apiKey } : {}) };
}

function settingsView(settings: AgentSettings): AgentSettingsView {
  return { source: settings.source, activeProviderId: settings.activeProviderId, providers: settings.providers.map(providerView) };
}

function legacyProviderId(path: string): string {
  // UUIDv5 in a private namespace: GET never writes, even on the first read after upgrading.
  const hash = createHash("sha1").update(Buffer.from("23e438a9c54744368f622141c70ca380", "hex")).update(path).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash.subarray(0, 16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export interface AgentTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface AgentToolSession {
  /** The tool host stopped (crashed or closed); a new one is needed. */
  readonly exited?: boolean;
  listTools(): Promise<AgentTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  close(): void;
}

export interface AgentChatRequest {
  messages: ({ role: "system"; content: string } | AgentWireMessage)[];
  tools: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
}

export interface AgentChatResult {
  message: AgentMessage;
  billedMicro?: number;
}

export type AgentChat = (request: AgentChatRequest, signal: AbortSignal) => Promise<AgentChatResult>;

export interface AgentAudio {
  bytes: Uint8Array;
  /** "audio/webm", "audio/mp4"... without codec parameters. */
  mime: string;
  /** BCP47 language of the speech, when known. */
  language?: string;
}

export type AgentTranscribe = (audio: AgentAudio) => Promise<string>;

export class AgentError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** AliasMode credits ran out; the conversation pauses until the workspace tops up. */
export class AgentCreditsError extends Error {}

/** Results above this are cut: one page snapshot of a busy feed can be 100k+ characters. */
export const TOOL_RESULT_MAX_CHARS = 40_000;
/** A script the agent reads is never cut: a cut source saved back would destroy the rest of the script. */
const SCRIPT_SOURCE_MAX_CHARS = 150_000;
/** Above this transcript size, old tool output is dropped once (keeps the cached prefix stable afterwards). */
const COMPACT_ABOVE_CHARS = 300_000;
const KEEP_RECENT_TOOL_RESULTS = 2;
const HELPER_IDLE_MS = 30 * 60_000;
const COMPACTED = "[Older tool output removed to save space. Call the tool again if you need it.]";
/** Tools that return files or images the agent cannot use. */
/** Tools that return files or images the agent cannot use, and browser_run_code: it runs in a Node `vm`,
    which is no sandbox, so a page that talks the agent into calling it could run code on this computer. */
const HIDDEN_TOOLS = new Set(["browser_take_screenshot", "browser_pdf_save", "browser_start_tracing", "browser_stop_tracing", "browser_install", "browser_run_code"]);
/** Downloads and upload files live in one folder; above this size the oldest files are deleted after a run. */
export const AGENT_FILES_MAX_BYTES = 1024 ** 3;
/** Older chats beyond this many are deleted when a new chat starts. */
export const AGENT_MAX_CONVERSATIONS = 200;
export const AGENT_TITLE_MAX_CHARS = 80;
/** Images per message, and the size of one image as a data URL. The app scales images down before it sends them. */
export const AGENT_MAX_IMAGES = 4;
export const AGENT_IMAGE_MAX_CHARS = 4_000_000;
/** One voice recording; OpenAI-compatible transcription servers take up to 25 MB. */
export const AGENT_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_SPEECH_MODEL = "whisper-1";

export const AGENT_SYSTEM_PROMPT = `You are the AliasMode agent. AliasMode is an antidetect browser manager: every profile is a separate browser identity with its own fingerprint, cookies and proxy. You work for the user inside their AliasMode app and act through tools.

How to work:
- Do the whole task yourself. Do not ask for confirmation; ask a question only when the task cannot be done without the answer.
- To act on a website in a profile: call aliasmode_browser_open without startupUrls (it opens the profile and selects it), then browser_navigate in the current tab. Profiles restore their saved tabs, so do not pile up new ones. Only one browser is selected at a time; use aliasmode_browser_select to switch between open browsers.
- Read pages with browser_snapshot and act with the element refs it returns. Prefer browser_navigate to a known URL over clicking through menus.
- Use aliasmode_profiles_list to find profiles by name, group, or proxy. When you create profiles that reuse proxies from other profiles, copy those proxy settings.
- Deleting a profile moves it to Trash. You can list Trash and restore profiles from it. You cannot empty Trash; only the user can.
- Close browsers you opened when the task no longer needs them, unless the user wants them open.
- You can run library scripts on profiles. Pass useCredentials when a script needs the profiles' saved logins. You can also create schedules and set a profile's run-on-open script.
- Use New identity only when the user asks for it and names the profile.
- When you write posts or messages, write natural text that fits the site and the account. Follow any SOP the user gives step by step.
- Finish with a brief report: the result first, then only what matters (findings, failures). Use a few short lines or a compact table; skip filler, step-by-step narration, side notes that do not change the result, and offers of further help.`;

const LOCAL_TOOLS: AgentTool[] = [
  {
    name: "aliasmode_trash_list",
    description: "List profiles in Trash.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "aliasmode_trash_restore",
    description: "Restore profiles from Trash.",
    inputSchema: {
      type: "object",
      properties: { profileIds: { type: "array", items: { type: "string" }, minItems: 1 } },
      required: ["profileIds"],
      additionalProperties: false,
    },
  },
];

export interface AgentRunnerOptions {
  root: string;
  /** Storage scope: the signed-in Cloud account, or "local". Undefined when signed out of Cloud. */
  scope: () => string | undefined;
  /** Starts the MCP helper for one conversation; `filesDir` is its working folder (browser downloads land there). */
  openTools: (filesDir: string) => AgentToolSession;
  /** Model provider: AliasMode credits (undefined without a Cloud account) or the user's own model. */
  cloudChat?: () => AgentChat | undefined;
  ownChat?: (settings: ModelConnection & { kind: AgentProviderKind }) => AgentChat;
  /** Speech-to-text on the user's own model server, for voice input. */
  ownTranscribe?: (settings: ModelConnection) => AgentTranscribe;
  trash: (operation: "list" | "restore", profileIds?: string[]) => Promise<unknown>;
  log?: (message: string) => void;
}

interface Active {
  conversation: AgentConversation;
  controller: AbortController;
  done: Promise<void>;
}

export class AgentRunner {
  private readonly active = new Map<string, Active>();
  private readonly helpers = new Map<string, { session: AgentToolSession; timer?: ReturnType<typeof setTimeout> }>();
  private pauses = 0;
  private closing = false;

  constructor(private readonly options: AgentRunnerOptions) {}

  private dir(): string {
    const scope = this.options.scope();
    if (!scope) throw new AgentError("Sign in to AliasMode Cloud first", 401);
    return join(this.options.root, "agent", scope.replace(/[^a-zA-Z0-9-]/g, "_"));
  }

  private conversationPath(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new AgentError("Unknown conversation", 404);
    return join(this.dir(), "conversations", `${id}.json`);
  }

  /** The only folder the agent may upload files from; browser downloads are saved inside it too. */
  filesDir(): string {
    return join(this.options.root, "agent", "files");
  }

  private settingsPath(): string {
    return join(this.options.root, "agent", "settings.json");
  }

  private settings(): AgentSettings {
    const empty: AgentSettings = { source: "aliasmode", providers: [], activeProviderId: null };
    if (!existsSync(this.settingsPath())) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.settingsPath(), "utf8"));
      if (Array.isArray(raw.providers)) {
        const providers = (raw.providers as unknown[]).map(storedProvider).filter((p) => p !== undefined);
        const active = providers.find((p) => p.id === raw.activeProviderId);
        return { providers, activeProviderId: active?.id ?? providers[0]?.id ?? null, source: raw.source === "own" && active?.baseUrl ? "own" : "aliasmode" };
      }
      if (!raw.baseUrl && !raw.model && !raw.apiKey && !raw.speechModel) return empty;
      const id = legacyProviderId(this.settingsPath());
      const baseUrl = providerUrl(raw.baseUrl)?.href.replace(/\/+$/, "") ?? "";
      const provider: AgentProvider = { id, kind: "custom", name: "Custom", baseUrl,
        model: typeof raw.model === "string" ? raw.model : "", speechModel: typeof raw.speechModel === "string" ? raw.speechModel : "",
        ...(typeof raw.apiKey === "string" ? { apiKey: raw.apiKey } : {}) };
      return { source: raw.source === "own" && baseUrl ? "own" : "aliasmode", providers: [provider], activeProviderId: id };
    } catch {
      return empty;
    }
  }

  settingsView(): AgentSettingsView {
    return settingsView(this.settings());
  }

  saveSettings(input: unknown): AgentSettingsView {
    const body = (input ?? {}) as Record<string, unknown>;
    if (body.source !== "aliasmode" && body.source !== "own") throw new AgentError("Choose a model source");
    const current = this.settings();
    if (body.activeProviderId !== undefined) {
      const provider = current.providers.find((p) => p.id === body.activeProviderId);
      if (!provider) throw new AgentError("Unknown provider", 404);
      current.activeProviderId = provider.id;
    }
    if (body.source === "own" && !current.activeProviderId) throw new AgentError("Choose a provider first");
    if (body.source === "own" && !current.providers.find((p) => p.id === current.activeProviderId)?.baseUrl) {
      throw new AgentError("Enter an HTTP(S) model server URL without credentials, query or fragment");
    }
    current.source = body.source;
    writeJson(this.settingsPath(), current, true);
    return settingsView(current);
  }

  saveProvider(input: unknown): { settings: AgentSettingsView; provider: AgentProviderView } {
    const body = (input ?? {}) as Record<string, unknown>;
    const { kind } = body;
    if (!isProviderKind(kind)) throw new AgentError("Choose a provider kind");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || [...name].length > 40) throw new AgentError("Enter a provider name of 1 to 40 characters");
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (!model) throw new AgentError("Enter the model name");
    const url = providerUrl(body.baseUrl === undefined ? providerUrls[kind] : body.baseUrl);
    const baseUrl = url?.href.replace(/\/+$/, "");
    if (kind !== "custom" && baseUrl !== providerUrls[kind]) throw new AgentError("Built-in providers use their official server. Choose Custom for another URL");
    if (!url || !baseUrl) throw new AgentError("Enter an HTTP(S) model server URL without credentials, query or fragment");
    const current = this.settings();
    const index = current.providers.findIndex((p) => p.id === body.id);
    const old = current.providers[index];
    if (body.id !== undefined && !old) throw new AgentError("Unknown provider", 404);
    if (!old && current.providers.length >= 20) throw new AgentError("At most 20 providers are allowed");
    if (body.apiKey !== undefined && typeof body.apiKey !== "string") throw new AgentError("Invalid API key");
    if (body.speechModel !== undefined && typeof body.speechModel !== "string") throw new AgentError("Invalid speech model");
    if (old?.apiKey && body.apiKey === undefined && providerUrl(old.baseUrl)?.origin !== url.origin) {
      throw new AgentError("Enter or clear the API key when changing the server origin");
    }
    const apiKey = body.apiKey === undefined ? old?.apiKey : body.apiKey.trim();
    if (kind !== "custom" && !apiKey) throw new AgentError("Enter the API key");
    const provider: AgentProvider = { id: old?.id ?? randomUUID(), kind, name, baseUrl, model,
      speechModel: body.speechModel?.trim() ?? old?.speechModel ?? "", ...(apiKey ? { apiKey } : {}) };
    if (old) current.providers[index] = provider;
    else current.providers.push(provider);
    // A key pasted into a display field or URL path would otherwise be returned by GET.
    for (const { apiKey: key } of current.providers) {
      if (isPrivateProviderKey(key) && current.providers.some((p) => [p.name, p.baseUrl, p.model, p.speechModel].some((v) => v.includes(key)))) {
        throw new AgentError("Keep API keys in the API key field only");
      }
    }
    current.activeProviderId ??= provider.id;
    writeJson(this.settingsPath(), current, true);
    return { settings: settingsView(current), provider: providerView(provider) };
  }

  deleteProvider(id: string): AgentSettingsView {
    const current = this.settings();
    const index = current.providers.findIndex((p) => p.id === id);
    if (index < 0) throw new AgentError("Unknown provider", 404);
    current.providers.splice(index, 1);
    if (id === current.activeProviderId) current.activeProviderId = current.providers[0]?.id ?? null;
    if (!current.providers.length) current.source = "aliasmode";
    writeJson(this.settingsPath(), current, true);
    return settingsView(current);
  }

  list(): AgentConversationSummary[] {
    const dir = join(this.dir(), "conversations");
    if (!existsSync(dir)) return [];
    const items: AgentConversationSummary[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const { messages: _messages, ...summary } = this.read(file.slice(0, -5));
        items.push(summary);
      } catch {}
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): AgentConversation {
    return this.read(id);
  }

  private read(id: string): AgentConversation {
    const path = this.conversationPath(id);
    if (!existsSync(path)) throw new AgentError("Unknown conversation", 404);
    const conversation = JSON.parse(readFileSync(path, "utf8")) as AgentConversation;
    if (!this.active.has(id)) {
      // A run that was cut by an app exit is no longer running, and models refuse tool calls without results.
      if (conversation.status === "running") conversation.status = "idle";
      answerOpenToolCalls(conversation.messages);
    }
    return conversation;
  }

  private save(conversation: AgentConversation): void {
    conversation.updatedAt = new Date().toISOString();
    writeJson(this.conversationPath(conversation.id), conversation, false);
  }

  pause(): () => void {
    this.pauses++;
    return () => { this.pauses--; };
  }

  start(prompt: unknown, images?: unknown): AgentConversation {
    const message = userMessage(prompt, images);
    const now = new Date().toISOString();
    const conversation: AgentConversation = {
      id: randomUUID(),
      title: cleanTitle(message.content) || "Image",
      createdAt: now,
      updatedAt: now,
      status: "idle",
      billedMicro: 0,
      messages: [message],
    };
    this.save(conversation);
    for (const old of this.list().slice(AGENT_MAX_CONVERSATIONS)) {
      if (!this.active.has(old.id)) rmSync(this.conversationPath(old.id), { force: true });
    }
    return this.launch(conversation);
  }

  send(id: string, prompt: unknown, images?: unknown): AgentConversation {
    const message = userMessage(prompt, images);
    if (this.active.has(id)) throw new AgentError("The agent is still working on this chat", 409);
    const conversation = this.read(id);
    conversation.messages.push(message);
    this.save(conversation);
    return this.launch(conversation);
  }

  /** Renames a chat. Its place in the history stays: a rename is not new activity. */
  rename(id: string, title: unknown): AgentConversationSummary {
    const text = cleanTitle(title);
    if (!text) throw new AgentError("Enter a name for the chat");
    // A running chat saves its own copy after every step, so the name goes on that copy.
    const conversation = this.active.get(id)?.conversation ?? this.read(id);
    conversation.title = text;
    writeJson(this.conversationPath(id), conversation, false);
    const { messages: _messages, ...summary } = conversation;
    return structuredClone(summary);
  }

  /** Voice input: turns one recording into text on the user's own model server. */
  async transcribe(input: unknown): Promise<string> {
    const body = (input ?? {}) as Record<string, unknown>;
    const mime = typeof body.mime === "string" ? body.mime.split(";")[0]!.trim().toLowerCase() : "";
    if (!/^audio\/[a-z0-9.+-]+$/.test(mime) || typeof body.audio !== "string" || !body.audio) throw new AgentError("Send an audio recording");
    if (body.audio.length > Math.ceil(AGENT_AUDIO_MAX_BYTES / 3) * 4) throw new AgentError("The recording is too long", 413);
    const bytes = new Uint8Array(Buffer.from(body.audio, "base64"));
    if (!bytes.length) throw new AgentError("Send an audio recording");
    const settings = this.settings();
    const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
    if (settings.source !== "own" || !provider?.baseUrl || !this.options.ownTranscribe) {
      throw new AgentError("Voice input needs your own model server with a speech-to-text endpoint. Set it up in the model menu.");
    }
    if (provider.kind === "gemini" || provider.kind === "anthropic") {
      throw new AgentError("For voice input, switch to OpenAI or a custom provider with an audio transcription endpoint");
    }
    const transcribe = this.options.ownTranscribe({ baseUrl: provider.baseUrl, model: provider.speechModel || DEFAULT_SPEECH_MODEL, apiKey: provider.apiKey });
    return (await transcribe({ bytes, mime, ...(typeof body.language === "string" && body.language ? { language: body.language } : {}) })).trim();
  }

  /** Continues a paused or failed run from where it stopped. */
  resume(id: string): AgentConversation {
    if (this.active.has(id)) throw new AgentError("The agent is still working on this chat", 409);
    return this.launch(this.read(id));
  }

  async stop(id: string): Promise<AgentConversation> {
    const active = this.active.get(id);
    if (active) {
      active.controller.abort();
      await active.done;
    }
    return this.read(id);
  }

  async remove(id: string): Promise<void> {
    await this.stop(id);
    this.closeHelper(id);
    rmSync(this.conversationPath(id), { force: true });
  }

  /** Stops every run, for an account change or app exit. */
  async stopAll(): Promise<void> {
    for (const active of this.active.values()) active.controller.abort();
    await Promise.all([...this.active.values()].map((active) => active.done));
    for (const id of [...this.helpers.keys()]) this.closeHelper(id);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    await this.stopAll();
  }

  private launch(conversation: AgentConversation): AgentConversation {
    if (this.closing || this.pauses) throw new AgentError("The agent is paused while AliasMode changes accounts or shuts down", 409);
    const chat = this.chat();
    const controller = new AbortController();
    conversation.status = "running";
    delete conversation.pauseReason;
    delete conversation.error;
    this.save(conversation);
    const done = this.loop(conversation, chat, controller.signal)
      .catch((error) => {
        if (error instanceof AgentCreditsError) {
          conversation.status = "paused";
          conversation.pauseReason = "credits";
        } else if (controller.signal.aborted) {
          conversation.status = "idle";
        } else {
          conversation.status = "error";
          conversation.error = error instanceof Error ? error.message : String(error);
          this.options.log?.(`agent run failed: ${conversation.error}`);
        }
      })
      .finally(() => {
        if (conversation.status === "running") conversation.status = "idle";
        try { this.save(conversation); } catch {}
        this.active.delete(conversation.id);
        this.idleHelper(conversation.id);
        try { pruneFiles(this.filesDir(), AGENT_FILES_MAX_BYTES); } catch {}
      });
    this.active.set(conversation.id, { conversation, controller, done });
    return structuredClone(conversation);
  }

  private chat(): AgentChat {
    const settings = this.settings();
    if (settings.source === "own") {
      const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
      if (!provider?.baseUrl || !provider.model || !this.options.ownChat) throw new AgentError("Set up your own model in Agent settings");
      return this.options.ownChat({ baseUrl: provider.baseUrl, model: provider.model, apiKey: provider.apiKey, kind: provider.kind });
    }
    const chat = this.options.cloudChat?.();
    if (!chat) throw new AgentError("Sign in to AliasMode Cloud to use AliasMode credits, or set up your own model in Agent settings", 401);
    return chat;
  }

  private helper(id: string): AgentToolSession {
    const existing = this.helpers.get(id);
    if (existing?.session.exited) this.closeHelper(id);
    else if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = undefined;
      return existing.session;
    }
    mkdirSync(this.filesDir(), { recursive: true });
    const session = this.options.openTools(this.filesDir());
    this.helpers.set(id, { session });
    return session;
  }

  /** Browsers the agent opened stay open between messages; an idle chat releases them. */
  private idleHelper(id: string): void {
    const helper = this.helpers.get(id);
    if (!helper) return;
    helper.timer = setTimeout(() => this.closeHelper(id), HELPER_IDLE_MS);
    if (typeof helper.timer === "object" && "unref" in helper.timer) helper.timer.unref();
  }

  private closeHelper(id: string): void {
    const helper = this.helpers.get(id);
    if (!helper) return;
    if (helper.timer) clearTimeout(helper.timer);
    this.helpers.delete(id);
    helper.session.close();
  }

  private async loop(conversation: AgentConversation, chat: AgentChat, signal: AbortSignal): Promise<void> {
    const tools = this.helper(conversation.id);
    while (!signal.aborted) {
      const available = [...(await tools.listTools()).filter((tool) => !HIDDEN_TOOLS.has(tool.name)), ...LOCAL_TOOLS];
      compact(conversation.messages);
      const result = await chat({
        messages: [{ role: "system", content: `${AGENT_SYSTEM_PROMPT}\n- You can upload files the user names in this chat, or files inside ${this.filesDir()}; files the browser downloads are saved there too.` }, ...conversation.messages.map(wireMessage)],
        tools: available.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description ?? "",
            parameters: tool.inputSchema ?? { type: "object", properties: {} },
          },
        })),
      }, signal);
      conversation.billedMicro += result.billedMicro ?? 0;
      const calls = result.message.tool_calls?.filter((call) => call?.function?.name) ?? [];
      conversation.messages.push({
        role: "assistant",
        content: result.message.content ?? null,
        ...(calls.length ? { tool_calls: calls.map((call) => ({
          id: call.id, type: "function" as const, function: { name: call.function.name, arguments: call.function.arguments ?? "{}" },
          ...(typeof call.extra_content?.google?.thought_signature === "string"
            ? { extra_content: { google: { thought_signature: call.extra_content.google.thought_signature } } } : {}),
        })) } : {}),
      });
      this.save(conversation);
      if (!calls.length) return;
      for (const call of calls) {
        const content = signal.aborted ? "Stopped by the user." : await this.callTool(tools, call.function.name, call.function.arguments, conversation.messages);
        conversation.messages.push({ role: "tool", tool_call_id: call.id, content });
        this.save(conversation);
      }
    }
  }

  private async callTool(tools: AgentToolSession, name: string, rawArgs: string | undefined, messages: AgentMessage[]): Promise<string> {
    if (HIDDEN_TOOLS.has(name)) return "Error: this tool is not available.";
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawArgs || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      args = parsed;
    } catch {
      return "Error: the tool arguments were not a valid JSON object.";
    }
    try {
      let text: string;
      if (name === "aliasmode_trash_list") text = JSON.stringify(await this.options.trash("list"));
      else if (name === "aliasmode_trash_restore") {
        const ids = Array.isArray(args.profileIds) ? args.profileIds.filter((id): id is string => typeof id === "string") : [];
        text = JSON.stringify(await this.options.trash("restore", ids));
      } else if (name === "aliasmode_profile_new_identity") {
        if (!(await namedByUser(tools, args.profileId, messages))) return "Error: New identity deletes a profile's data. Ask the user to name the profile they want reset.";
        text = await tools.callTool(name, args);
      } else if (name === "browser_file_upload" && args.paths !== undefined) {
        const paths = uploadPaths(args.paths, this.filesDir(), messages);
        if (!paths) return `Error: upload only files the user named in this chat, or files inside ${this.filesDir()}.`;
        text = await tools.callTool(name, { ...args, paths });
      } else text = await tools.callTool(name, args);
      if (name === "aliasmode_scripts_get") {
        return text.length > SCRIPT_SOURCE_MAX_CHARS ? "Error: this script is too large for the agent to edit. Ask the user to edit it by hand." : text;
      }
      return text.length > TOOL_RESULT_MAX_CHARS
        ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n[Output cut at ${TOOL_RESULT_MAX_CHARS} characters.]`
        : text;
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}

function answerOpenToolCalls(messages: AgentMessage[]): void {
  const index = messages.findLastIndex((message) => message.role === "assistant" && message.tool_calls?.length);
  if (index < 0) return;
  const answered = new Set(messages.slice(index + 1).map((message) => message.tool_call_id));
  for (const call of messages[index]!.tool_calls!) {
    if (!answered.has(call.id)) messages.push({ role: "tool", tool_call_id: call.id, content: "Stopped before this tool finished." });
  }
}

/**
 * New identity deletes a profile's data, so it runs only on a profile whose id or name the user typed in one
 * of their own messages; a web page cannot add to those. A name the agent gave in this chat does not count:
 * it could be any word the user typed.
 */
async function namedByUser(tools: AgentToolSession, profileId: unknown, messages: AgentMessage[]): Promise<boolean> {
  if (typeof profileId !== "string" || !profileId || renamedHere(profileId, messages)) return false;
  let profiles: { id: string; name: string }[] = [];
  try {
    const listed = (JSON.parse(await tools.callTool("aliasmode_profiles_list", {})) as { profiles?: unknown }).profiles;
    if (Array.isArray(listed)) profiles = listed;
  } catch { /* an error text, not a list */ }
  const name = profiles.find((profile) => profile.id === profileId)?.name;
  const candidates = [profileId, ...profiles.flatMap((profile) => [profile.id, profile.name])].filter((value) => typeof value === "string" && value);
  const named = new Set(messages.filter((message) => message.role === "user").flatMap((message) => namesIn(message.content ?? "", candidates)));
  return named.has(normalized(profileId)) || (typeof name === "string" && !!name && named.has(normalized(name)));
}

function renamedHere(profileId: string, messages: AgentMessage[]): boolean {
  return messages.some((message) => message.tool_calls?.some((call) => {
    if (call.function.name !== "aliasmode_profile_update") return false;
    try {
      const args = JSON.parse(call.function.arguments || "{}");
      return args?.profileId === profileId && !!args.set && typeof args.set === "object" && "name" in args.set;
    } catch { return false; }
  }));
}

function normalized(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * The profile names and ids in `text`, compared case-insensitively. At each place only the longest one counts,
 * and only with no letter or digit right before or after it: "Shop 1" names Shop 1, not Shop, and nothing in "Shop 12".
 */
function namesIn(text: string, candidates: string[]): string[] {
  const word = /[\p{L}\p{N}]/u;
  const source = normalized(text);
  const values = [...new Set(candidates.map(normalized))].sort((a, b) => b.length - a.length);
  const found: string[] = [];
  for (let at = 0; at < source.length; at++) {
    if (word.test(source[at - 1] ?? "")) continue;
    const value = values.find((candidate) => source.startsWith(candidate, at));
    if (value && !word.test(source[at + value.length] ?? "")) found.push(value);
  }
  return found;
}

/**
 * Files inside the agent folder upload as they are. A web page cannot add to the user's own messages, so a
 * path the user typed is theirs to upload: it is copied into the agent folder, the only folder the browser
 * tools may read. Anything else is refused (null).
 */
function uploadPaths(paths: unknown, dir: string, messages: AgentMessage[]): string[] | null {
  const root = resolve(dir) + sep;
  const typed = messages.filter((message) => message.role === "user").map((message) => message.content ?? "").join("\n");
  if (!Array.isArray(paths)) return null;
  const result: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string" || !isAbsolute(path)) return null;
    if (resolve(path).startsWith(root)) result.push(resolve(path));
    else if (typed.includes(path) && existsSync(path) && statSync(path).isFile()) {
      // Its own folder keeps the original file name, which the site sees.
      const copy = join(dir, "uploads", randomUUID().slice(0, 8), basename(path));
      mkdirSync(dirname(copy), { recursive: true });
      copyFileSync(path, copy);
      result.push(copy);
    } else return null;
  }
  return result;
}

/** Deletes the oldest files until the folder is under `maxBytes`. */
export function pruneFiles(dir: string, maxBytes: number): void {
  if (!existsSync(dir)) return;
  const files = (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => join(dir, name))
    .flatMap((path) => {
      const stat = statSync(path);
      return stat.isFile() ? [{ path, size: stat.size, mtime: stat.mtimeMs }] : [];
    })
    .sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (total <= maxBytes) break;
    rmSync(file.path, { force: true });
    total -= file.size;
  }
}

function cleanTitle(title: unknown): string {
  return typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, AGENT_TITLE_MAX_CHARS) : "";
}

/** One user message: text, images, or both. */
function userMessage(prompt: unknown, images: unknown): AgentMessage {
  const attached = cleanImages(images);
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text && !attached.length) throw new AgentError("Write what the agent should do");
  return { role: "user", content: text, ...(attached.length ? { images: attached } : {}) };
}

function cleanImages(images: unknown): string[] {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images) || images.length > AGENT_MAX_IMAGES) throw new AgentError(`Attach up to ${AGENT_MAX_IMAGES} images`);
  for (const image of images) {
    if (typeof image !== "string" || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(image)) {
      throw new AgentError("Attach PNG, JPEG, WebP or GIF images");
    }
    if (image.length > AGENT_IMAGE_MAX_CHARS) throw new AgentError("An attached image is too large", 413);
  }
  return images;
}

/** OpenAI vision format: a user message with images becomes a text part followed by image parts. */
export function wireMessage(message: AgentMessage): AgentWireMessage {
  const { images, ...rest } = message;
  if (!images?.length) return rest;
  return {
    ...rest,
    content: [
      ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ],
  };
}

/** Drops old tool output in one step when the transcript grows large, so later requests reuse a stable prefix. */
export function compact(messages: AgentMessage[]): void {
  const size = messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
  if (size <= COMPACT_ABOVE_CHARS) return;
  const toolIndexes = messages.flatMap((message, index) => message.role === "tool" ? [index] : []);
  for (const index of toolIndexes.slice(0, -KEEP_RECENT_TOOL_RESULTS)) {
    const message = messages[index]!;
    if ((message.content?.length ?? 0) > COMPACTED.length) message.content = COMPACTED;
  }
}

function writeJson(path: string, value: unknown, secret: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), secret ? { mode: 0o600 } : undefined);
  if (secret) try { chmodSync(temp, 0o600); } catch {}
  renameSync(temp, path);
}

/** Text of an MCP tools/call result; images become a note, since the agent reads snapshots instead. */
export function toolResultText(result: any): string {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.map((part: any) => part?.type === "text" ? String(part.text ?? "") : `[${part?.type ?? "content"} omitted]`).join("\n");
  return result?.isError ? `Error: ${text}` : text;
}

type HelperChild = ChildProcessByStdio<Writable, Readable, null>;

/** One `aliasmode-mcp serve` process: the same tool host that Claude and the Cloud tunnel use. */
export class McpHelperSession implements AgentToolSession {
  private readonly child: HelperChild;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  exited = false;
  private readonly ready: Promise<void>;

  constructor(spawnChild: () => HelperChild) {
    this.child = spawnChild();
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = typeof message?.id === "number" ? this.pending.get(message.id) : undefined;
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(String(message.error.message ?? "MCP error")));
      else waiter.resolve(message.result);
    });
    const fail = () => {
      this.exited = true;
      for (const waiter of this.pending.values()) waiter.reject(new Error("The AliasMode tool host stopped"));
      this.pending.clear();
    };
    this.child.once("error", fail);
    this.child.once("close", fail);
    this.child.stdin.on("error", () => {});
    this.ready = this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "aliasmode-agent", version: "1" },
    }).then(() => this.write({ jsonrpc: "2.0", method: "notifications/initialized" }));
    this.ready.catch(() => {});
  }

  private write(message: unknown): void {
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: unknown): Promise<any> {
    if (this.exited) return Promise.reject(new Error("The AliasMode tool host stopped"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async listTools(): Promise<AgentTool[]> {
    await this.ready;
    return (await this.request("tools/list", {}))?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ready;
    return toolResultText(await this.request("tools/call", { name, arguments: args }));
  }

  close(): void {
    if (this.exited) return;
    this.child.stdin.end();
    const timer = setTimeout(() => { if (!this.exited) this.child.kill(); }, 30_000);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
  }
}

/** The same MCP host run inside this process (source checkouts), reached through an in-memory MCP client. */
export class InProcessToolSession implements AgentToolSession {
  exited = false;
  private readonly host: Promise<{ client: any; close(): Promise<void> }>;

  constructor(connect: () => Promise<{ client: any; close(): Promise<void> }>) {
    this.host = connect();
    this.host.catch(() => { this.exited = true; });
  }

  async listTools(): Promise<AgentTool[]> {
    return (await (await this.host).client.listTools()).tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    // Opening a profile can take minutes; the SDK default would give up after one.
    return toolResultText(await (await this.host).client.callTool({ name, arguments: args }, undefined, { timeout: 30 * 60_000 }));
  }

  close(): void {
    this.exited = true;
    void this.host.then((host) => host.close(), () => {});
  }
}

export function spawnMcpHelper(helperPath: string, env: NodeJS.ProcessEnv, cwd: string): HelperChild {
  // Playwright saves browser downloads under the working folder, so it is the agent's files folder.
  return spawn(helperPath, ["serve"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env, cwd });
}

// Gemini validates signatures on tool results; other endpoints only understand the standard fields.
function standardMessages(messages: AgentChatRequest["messages"]): AgentChatRequest["messages"] {
  return messages.map((m) => m.role === "assistant" && m.tool_calls?.some((call) => call.extra_content)
    ? { ...m, tool_calls: m.tool_calls.map(({ extra_content, ...call }) => call) } : m);
}

function geminiMessages(messages: AgentChatRequest["messages"]): AgentChatRequest["messages"] {
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    const [first, ...parallel] = m.tool_calls;
    if (first!.extra_content?.google?.thought_signature) return m;
    // Only the first parallel call needs a signature when importing another model's history.
    return { ...m, tool_calls: [{ ...first!, extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } }, ...parallel] };
  });
}

const geminiSchemaFields = new Set(["type", "title", "description", "format", "nullable", "default", "enum", "example",
  "minimum", "maximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "items", "properties",
  "required", "minProperties", "maxProperties", "propertyOrdering", "anyOf"]);

function modelTools(tools: AgentChatRequest["tools"], kind?: AgentProviderKind): AgentChatRequest["tools"] {
  if (!kind || kind === "custom") return tools;
  function adapt(schema: Record<string, unknown>, root: boolean): void {
    for (const key of Object.keys(schema)) {
      if ((root && ["oneOf", "allOf", "anyOf", "not"].includes(key)) || (kind === "gemini" && !geminiSchemaFields.has(key))) delete schema[key];
    }
    if (kind !== "gemini") return;
    // Traverse schemas, not arbitrary dictionaries: a tool argument can itself be named "not".
    for (const child of [...Object.values(schema.properties ?? {}), schema.items, ...(Array.isArray(schema.anyOf) ? schema.anyOf : [])]) {
      if (child && typeof child === "object") adapt(child, false);
    }
  }
  const copy = structuredClone(tools);
  for (const { function: fn } of copy) {
    adapt(fn.parameters, true);
    if (fn.name === "aliasmode_profiles_replace_proxies") {
      fn.description += " Provide exactly one of replacements or csv. Each replacement must identify exactly one of profileId or username.";
    }
    if (kind === "gemini" && fn.name === "aliasmode_schedules_save") fn.description += " If provided, everyHours must be greater than zero.";
  }
  return copy;
}

async function providerError(response: Response, key?: string, transcription = false): Promise<AgentError> {
  const text = await response.text().catch(() => "");
  const transcription404 = transcription && response.status === 404;
  let message: unknown;
  try {
    const body = JSON.parse(text);
    message = transcription404
      ? [body?.error?.message, body?.error, body?.message].find((v) => typeof v === "string" && v.trim())
      : body?.error?.message ?? body?.error ?? body?.message;
  } catch {
    if (!transcription404 && response.headers.get("content-type")?.startsWith("text/plain")) message = text;
  }
  if (transcription404 && !message) return new AgentError("Your model server has no speech-to-text endpoint", 502);
  let detail = typeof message === "string" ? message : "";
  if (key && detail.includes(key)) detail = key.length < 8 ? "" : detail.replaceAll(key, "[REDACTED]");
  detail = key && detail.includes(key) ? "" : detail.trim();
  return new AgentError(`Your model server answered ${response.status}${detail ? `: ${[...detail.slice(0, 400)].slice(0, 200).join("")}` : ""}`, 502);
}

function isPrivateProviderKey(key?: string): key is string {
  return typeof key === "string" && key.length >= 8 && key !== "lm-studio";
}

function checkProviderReply(value: unknown, key?: string): void {
  if (!isPrivateProviderKey(key)) return;
  if (typeof value === "string" && value.includes(key)) throw new AgentError("Provider response contained private credentials", 502);
  if (value && typeof value === "object") {
    for (const field of Object.values(value)) checkProviderReply(field, key);
  }
}

/** OpenAI-compatible chat completions on the user's own server (Ollama, LM Studio, OpenRouter, OpenAI...). */
export function ownModelChat(
  settings: ModelConnection & { kind?: AgentProviderKind },
  fetchFn: typeof fetch = fetch,
): AgentChat {
  return async (request, signal) => {
    let response: Response;
    try {
      response = await fetchFn(`${settings.baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: settings.model, messages: settings.kind === "gemini" ? geminiMessages(request.messages) : standardMessages(request.messages),
          tools: modelTools(request.tools, settings.kind) }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AgentError("Your model server did not answer", 502);
    }
    if (!response.ok) throw await providerError(response, settings.apiKey);
    const body = await response.json().catch(() => undefined) as any;
    const message = body?.choices?.[0]?.message;
    if (!message) throw new AgentError("Your model server sent no answer", 502);
    checkProviderReply(message, settings.apiKey);
    return { message };
  };
}

const AUDIO_EXTENSIONS: Record<string, string> = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac" };

/** OpenAI-compatible speech-to-text (`/audio/transcriptions`) on the user's own server: OpenAI, Groq, LocalAI, Speaches... */
export function ownModelTranscribe(
  settings: { baseUrl: string; model: string; apiKey?: string },
  fetchFn: typeof fetch = fetch,
): AgentTranscribe {
  return async (audio) => {
    const form = new FormData();
    form.append("file", new Blob([audio.bytes as Uint8Array<ArrayBuffer>], { type: audio.mime }), `speech.${AUDIO_EXTENSIONS[audio.mime] ?? "webm"}`);
    form.append("model", settings.model);
    const language = audio.language?.split("-")[0]?.toLowerCase();
    if (language && /^[a-z]{2,3}$/.test(language)) form.append("language", language);
    // Whisper writes Chinese in Simplified characters unless the prompt shows Traditional ones.
    if (/^zh-(tw|hk|mo|hant)\b/i.test(audio.language ?? "")) form.append("prompt", "以下是繁體中文的句子。");
    let response: Response;
    try {
      response = await fetchFn(`${settings.baseUrl}/audio/transcriptions`, {
        method: "POST",
        redirect: "error",
        headers: settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {},
        body: form,
      });
    } catch {
      throw new AgentError("Your model server did not answer", 502);
    }
    if (!response.ok) throw await providerError(response, settings.apiKey, true);
    const body = await response.json().catch(() => undefined) as any;
    if (typeof body?.text !== "string") throw new AgentError("Your model server sent no transcript", 502);
    checkProviderReply(body.text, settings.apiKey);
    return body.text;
  };
}

/** AliasMode credits: Cloud forwards to the agent model and charges the free allowance, then the wallet. */
export function cloudChat(call: (body: unknown, signal: AbortSignal) => Promise<any>): AgentChat {
  return async (request, signal) => {
    let body: any;
    try {
      body = await call({ messages: standardMessages(request.messages), tools: request.tools }, signal);
    } catch (error) {
      if (error instanceof CloudApiError && error.status === 402) throw new AgentCreditsError(error.message);
      throw error;
    }
    const message = body?.choices?.[0]?.message;
    if (!message) throw new AgentError("The AliasMode agent model sent no answer", 502);
    return { message, billedMicro: Number(body?.aliasmode?.billedMicro) || 0 };
  };
}
