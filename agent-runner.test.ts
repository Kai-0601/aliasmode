import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  AGENT_AUDIO_MAX_BYTES,
  AGENT_IMAGE_MAX_CHARS,
  AGENT_MAX_CONVERSATIONS,
  AGENT_MAX_IMAGES,
  AgentRunner,
  McpHelperSession,
  TOOL_RESULT_MAX_CHARS,
  cloudChat,
  compact,
  ownModelChat,
  ownModelTranscribe,
  wireMessage,
  pruneFiles,
  type AgentChat,
  type AgentChatRequest,
  type AgentConversation,
  type AgentMessage,
  type AgentRunnerOptions,
  type AgentToolSession,
} from "./agent-runner.ts";
import { CloudApiError } from "./cloud-client.ts";
import { connectInProcess } from "./agent/in-process-host.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeTools(calls: { name: string; args: Record<string, unknown> }[] = []) {
  let closed = 0;
  const session: AgentToolSession = {
    listTools: async () => [
      { name: "aliasmode_profiles_list", description: "List", inputSchema: { type: "object" } },
      { name: "browser_take_screenshot", description: "Screenshot" },
    ],
    callTool: async (name, args) => {
      calls.push({ name, args });
      return name === "big" ? "x".repeat(TOOL_RESULT_MAX_CHARS + 10) : `result of ${name}`;
    },
    close: () => { closed++; },
  };
  return { session, calls, closed: () => closed };
}

function toolCall(id: string, name: string, args: unknown = {}): AgentMessage {
  return { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

function runner(chat: AgentChat, overrides: Partial<AgentRunnerOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "aliasmode-agent-"));
  roots.push(root);
  const tools = fakeTools();
  const agent = new AgentRunner({
    root,
    scope: () => "local",
    openTools: () => tools.session,
    cloudChat: () => chat,
    trash: async (operation, ids) => ({ operation, ids }),
    ...overrides,
  });
  return { agent, tools, root };
}

async function settled(agent: AgentRunner, id: string): Promise<AgentConversation> {
  for (let i = 0; i < 200; i++) {
    const conversation = agent.get(id);
    if (conversation.status !== "running") return conversation;
    await Bun.sleep(5);
  }
  throw new Error("run did not settle");
}

describe("AgentRunner", () => {
  test("runs tool steps until the model answers, and saves the transcript", async () => {
    const requests: Parameters<AgentChat>[0][] = [];
    const answers: AgentMessage[] = [
      toolCall("c1", "aliasmode_profiles_list"),
      toolCall("c2", "big"),
      toolCall("c3", "aliasmode_trash_restore", { profileIds: ["p1"] }),
      { role: "assistant", content: "Done: 2 profiles found." },
    ];
    const { agent, tools } = runner(async (request) => {
      requests.push(structuredClone(request));
      return { message: answers.shift()!, billedMicro: 1_000 };
    });
    const started = agent.start("  List my profiles  ");
    expect(started.status).toBe("running");
    expect(started.title).toBe("List my profiles");
    const done = await settled(agent, started.id);
    expect(done.status).toBe("idle");
    expect(done.billedMicro).toBe(4_000);
    expect(done.messages.at(-1)).toEqual({ role: "assistant", content: "Done: 2 profiles found." });
    expect(tools.calls.map((call) => call.name)).toEqual(["aliasmode_profiles_list", "big"]);
    const results = done.messages.filter((message) => message.role === "tool");
    expect(results[0]).toEqual({ role: "tool", tool_call_id: "c1", content: "result of aliasmode_profiles_list" });
    expect(results[1]!.content!.length).toBeLessThan(TOOL_RESULT_MAX_CHARS + 100);
    expect(results[1]!.content).toContain("Output cut");
    expect(results[2]!.content).toBe(JSON.stringify({ operation: "restore", ids: ["p1"] }));
    // System prompt first; screenshots hidden; Trash tools added.
    expect(requests[0]!.messages[0]!.role).toBe("system");
    const names = requests[0]!.tools.map((tool) => tool.function.name);
    expect(names).toContain("aliasmode_trash_restore");
    expect(names).not.toContain("browser_take_screenshot");
    expect(agent.list().map((item) => item.id)).toEqual([started.id]);
  });

  test("pauses when credits run out and continues the same transcript", async () => {
    let fail = true;
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), {
      cloudChat: () => cloudChat(async () => {
        if (fail) throw new CloudApiError("Not enough credits", "insufficient_credits", 402);
        return { choices: [{ message: { role: "assistant", content: "Finished." } }], aliasmode: { billedMicro: 250 } };
      }),
    });
    const started = agent.start("Do it");
    const paused = await settled(agent, started.id);
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("credits");
    fail = false;
    agent.resume(started.id);
    const done = await settled(agent, started.id);
    expect(done.status).toBe("idle");
    expect(done.pauseReason).toBeUndefined();
    expect(done.billedMicro).toBe(250);
    expect(done.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  test("stop answers pending tool calls so the transcript stays valid", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { agent } = runner(async (_request, signal) => {
      await gate;
      if (signal.aborted) throw new Error("aborted");
      return { message: { role: "assistant", content: null, tool_calls: [
        { id: "a", type: "function", function: { name: "aliasmode_profiles_list", arguments: "{}" } },
      ] } };
    });
    const started = agent.start("Loop");
    const stopping = agent.stop(started.id);
    release();
    const stopped = await stopping;
    expect(stopped.status).toBe("idle");
    expect(() => agent.send(started.id, "next")).not.toThrow();
    await agent.stop(started.id);
  });

  test("a crashed tool host is replaced, and a cut transcript is repaired on load", async () => {
    let opened = 0;
    const dead = { exited: true, listTools: async () => { throw new Error("The AliasMode tool host stopped"); }, callTool: async () => "", close: () => {} };
    const { agent, root } = runner(async () => ({ message: { role: "assistant", content: "ok" } }), {
      openTools: () => (opened++ === 0 ? dead : fakeTools().session),
    });
    const first = agent.start("one");
    expect((await settled(agent, first.id)).status).toBe("error");
    agent.resume(first.id);
    expect((await settled(agent, first.id)).status).toBe("idle");
    expect(opened).toBe(2);

    // An app exit after the model asked for tools but before their results.
    const path = join(root, "agent", "local", "conversations", `${first.id}.json`);
    const saved = JSON.parse(await Bun.file(path).text());
    saved.status = "running";
    saved.messages.push(toolCall("x1", "aliasmode_profiles_list"));
    await Bun.write(path, JSON.stringify(saved));
    const loaded = agent.get(first.id);
    expect(loaded.status).toBe("idle");
    expect(loaded.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "x1", content: "Stopped before this tool finished." });
  });

  test("hides code execution and only uploads files from the agent folder", async () => {
    const requests: Parameters<AgentChat>[0][] = [];
    let step = 0;
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const userDir = mkdtempSync(join(tmpdir(), "aliasmode-upload-"));
    roots.push(userDir);
    const userFile = join(userDir, "photo.jpg");
    writeFileSync(userFile, "jpg");
    const { agent } = runner(async (request) => {
      requests.push(request);
      const folder = agent.filesDir();
      const answers: AgentMessage[] = [
        toolCall("u1", "browser_file_upload", { paths: ["/etc/passwd"] }),
        toolCall("u2", "browser_file_upload", { paths: [join(folder, "..", "settings.json")] }),
        toolCall("u3", "browser_file_upload", { paths: [join(folder, "photo.png")] }),
        toolCall("u4", "browser_file_upload", { paths: [userFile] }),
        { role: "assistant", content: "done" },
      ];
      return { message: answers[step++]! };
    }, {
      openTools: () => ({
        listTools: async () => [{ name: "browser_run_code" }, { name: "browser_file_upload" }],
        callTool: async (name, args) => { calls.push({ name, args }); return "uploaded"; },
        close: () => {},
      }),
    });
    const done = await settled(agent, agent.start(`upload ${userFile}`).id);
    expect(requests[0]!.tools.map((tool) => tool.function.name)).not.toContain("browser_run_code");
    const results = done.messages.filter((message) => message.role === "tool").map((message) => message.content);
    expect(results[0]).toContain("upload only files");
    expect(results[1]).toContain("upload only files");
    expect(results[2]).toBe("uploaded");
    expect(results[3]).toBe("uploaded");
    expect(calls).toHaveLength(2);
    // The user's own file is uploaded from a copy inside the agent folder.
    const copied = (calls[1]!.args.paths as string[])[0]!;
    expect(copied.startsWith(join(agent.filesDir(), "uploads"))).toBe(true);
    expect(basename(copied)).toBe("photo.jpg");
    expect(readFileSync(copied, "utf8")).toBe("jpg");
  });

  test("refuses hidden tools even when the model names them", async () => {
    const calls: string[] = [];
    const requests: Parameters<AgentChat>[0][] = [];
    let step = 0;
    const { agent } = runner(async (request) => {
      requests.push(request);
      return { message: [toolCall("h1", "browser_run_code", { code: "1" }), { role: "assistant", content: "done" }][step++]! as AgentMessage };
    }, {
      openTools: () => ({
        listTools: async () => [{ name: "browser_run_code" }, { name: "aliasmode_scripts_run" }],
        callTool: async (name) => { calls.push(name); return "ran"; },
        close: () => {},
      }),
    });
    const done = await settled(agent, agent.start("run it").id);
    expect(done.messages.filter((message) => message.role === "tool").map((message) => message.content)).toEqual(["Error: this tool is not available."]);
    expect(requests[0]!.tools.map((tool) => tool.function.name)).toEqual(["aliasmode_scripts_run", "aliasmode_trash_list", "aliasmode_trash_restore"]);
    expect(calls).toEqual([]);
  });

  test("runs New identity only on a profile the user named by id or exact name", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let step = 0;
    const requests: Parameters<AgentChat>[0][] = [];
    const { agent } = runner(async (request) => {
      requests.push(request);
      return {
        message: [
          toolCall("n1", "aliasmode_profile_new_identity", { profileId: "p-shop" }),
          toolCall("n2", "aliasmode_profile_new_identity", { profileId: "p-12" }),
          toolCall("n3", "aliasmode_profile_new_identity", { profileId: "p-other" }),
          toolCall("n4", "aliasmode_profile_new_identity", { profileId: "p-id-typed" }),
          { role: "assistant", content: "done" },
        ][step++]! as AgentMessage,
      };
    }, {
      openTools: () => ({
        listTools: async () => [{ name: "aliasmode_profile_new_identity" }, { name: "aliasmode_profiles_list" }],
        callTool: async (name, args) => {
          calls.push({ name, args });
          return name === "aliasmode_profiles_list"
            ? JSON.stringify({ profiles: [{ id: "p-shop", name: "Shop 1" }, { id: "p-12", name: "Shop 12" }, { id: "p-other", name: "Other" }, { id: "p-id-typed", name: "Typed" }] })
            : "reset";
        },
        close: () => {},
      }),
    });
    const done = await settled(agent, agent.start("Give Shop 1 and p-id-typed a new identity").id);
    expect(requests[0]!.tools.map((tool) => tool.function.name)).toContain("aliasmode_profile_new_identity");
    const refused = "Error: New identity deletes a profile's data. Ask the user to name the profile they want reset.";
    expect(done.messages.filter((message) => message.role === "tool").map((message) => message.content)).toEqual(["reset", refused, refused, "reset"]);
    expect(calls.filter((call) => call.name === "aliasmode_profile_new_identity").map((call) => call.args.profileId)).toEqual(["p-shop", "p-id-typed"]);
  });

  async function newIdentityResults(prompt: string, targets: string[]) {
    const calls: string[] = [];
    let step = 0;
    const { agent } = runner(async () => ({
      message: (step < targets.length ? toolCall(`n${step}`, "aliasmode_profile_new_identity", { profileId: targets[step++] }) : { role: "assistant", content: "done" }) as AgentMessage,
    }), {
      openTools: () => ({
        listTools: async () => [{ name: "aliasmode_profile_new_identity" }],
        callTool: async (name, args) => {
          if (name === "aliasmode_profiles_list") {
            return JSON.stringify({ profiles: [["p-shop", "Shop"], ["p-shop1", "Shop 1"], ["p-b", "B"], ["p-bob", "Bob"], ["p-full", "ＭＡＲＫＥＴ"]].map(([id, name]) => ({ id, name })) });
          }
          calls.push(String(args.profileId));
          return "reset";
        },
        close: () => {},
      }),
    });
    const conversation = await settled(agent, agent.start(prompt).id);
    return { results: conversation.messages.filter((message) => message.role === "tool").map((message) => message.content === "reset"), calls };
  }

  test("New identity counts only the longest profile name at each place, ignores case, and matches one-letter names as words", async () => {
    expect((await newIdentityResults("reset Shop 1", ["p-shop1", "p-shop"])).results).toEqual([true, false]);
    expect((await newIdentityResults("reset Shop and Shop 12", ["p-shop", "p-shop1"])).results).toEqual([true, false]);
    expect((await newIdentityResults("reset shop 1 please", ["p-shop1"])).results).toEqual([true]);
    expect((await newIdentityResults("reset market", ["p-full"])).results).toEqual([true]);
    expect((await newIdentityResults("reset b", ["p-b", "p-bob"])).results).toEqual([true, false]);
    expect((await newIdentityResults("reset Bob", ["p-b", "p-bob"])).results).toEqual([false, true]);
  });

  test("refuses New identity for a profile the agent renamed in this chat", async () => {
    let step = 0;
    const calls: string[] = [];
    const { agent } = runner(async () => ({
      message: [
        toolCall("r1", "aliasmode_profile_update", { profileId: "p-victim", set: { name: "Shop 1" } }),
        toolCall("r2", "aliasmode_profile_new_identity", { profileId: "p-victim" }),
        { role: "assistant", content: "done" },
      ][step++]! as AgentMessage,
    }), {
      openTools: () => ({
        listTools: async () => [{ name: "aliasmode_profile_new_identity" }, { name: "aliasmode_profile_update" }],
        callTool: async (name, args) => {
          calls.push(name);
          return name === "aliasmode_profiles_list" ? JSON.stringify({ profiles: [{ id: "p-victim", name: "Shop 1" }] }) : `ok ${args.profileId}`;
        },
        close: () => {},
      }),
    });
    const done = await settled(agent, agent.start("Give Shop 1 a new identity").id);
    expect(done.messages.filter((message) => message.role === "tool").map((message) => message.content)[1]).toContain("Ask the user to name the profile");
    expect(calls).not.toContain("aliasmode_profile_new_identity");
  });

  test("keeps the newest chats and prunes the files folder to its size cap", async () => {
    const { agent, root } = runner(async () => ({ message: { role: "assistant", content: "ok" } }));
    const dir = join(root, "agent", "local", "conversations");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < AGENT_MAX_CONVERSATIONS + 5; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, title: "old", createdAt: "", updatedAt: new Date(2020, 0, 1, 0, i).toISOString(), status: "idle", billedMicro: 0, messages: [] }));
    }
    const fresh = agent.start("new");
    await settled(agent, fresh.id);
    const kept = agent.list();
    expect(kept).toHaveLength(AGENT_MAX_CONVERSATIONS);
    expect(kept[0]!.id).toBe(fresh.id);

    const files = join(root, "files");
    mkdirSync(join(files, "sub"), { recursive: true });
    writeFileSync(join(files, "old.bin"), "a".repeat(600));
    utimesSync(join(files, "old.bin"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    writeFileSync(join(files, "sub", "new.bin"), "b".repeat(600));
    pruneFiles(files, 1000);
    expect(existsSync(join(files, "old.bin"))).toBe(false);
    expect(existsSync(join(files, "sub", "new.bin"))).toBe(true);
  });

  test("reads legacy settings without writing and keeps the original key on migration", () => {
    const { agent, root } = runner(async () => ({ message: { role: "assistant", content: "ok" } }));
    const path = join(root, "agent", "settings.json");
    mkdirSync(join(root, "agent"), { recursive: true });
    const legacy = JSON.stringify({ source: "own", baseUrl: "http://localhost:11434/v1/", model: "qwen3", apiKey: "secret", speechModel: "whisper" });
    writeFileSync(path, legacy);
    const view = agent.settingsView();
    expect(readFileSync(path, "utf8")).toBe(legacy);
    expect(view.providers).toEqual([{ id: view.activeProviderId!, kind: "custom", name: "Custom", baseUrl: "http://localhost:11434/v1", model: "qwen3", hasKey: true, speechModel: "whisper" }]);
    expect(JSON.stringify(view)).not.toContain("secret");
    expect(agent.saveSettings({ source: "own", activeProviderId: view.activeProviderId })).toEqual(view);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.apiKey).toBeUndefined();
    expect(saved.providers[0].apiKey).toBe("secret");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("rejects invalid providers and the 21st entry without changing settings", () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }));
    const valid = { kind: "openai", name: "Work", model: "chat", apiKey: "fixture-api-key" };
    for (const fields of [{ kind: "wrong" }, { kind: "custom" }, { name: " " }, { name: "a".repeat(41) }, { model: "" },
      { baseUrl: "file:///tmp" }, { baseUrl: "https://user:pass@host/" }, { id: "unknown" }, { apiKey: null }]) {
      expect(() => agent.saveProvider({ ...valid, ...fields })).toThrow();
    }
    for (let i = 0; i < 20; i++) agent.saveProvider(valid);
    const before = agent.settingsView();
    expect(() => agent.saveProvider(valid)).toThrow("20");
    expect(() => agent.saveSettings({ source: "own", activeProviderId: "missing" })).toThrow();
    expect(agent.settingsView()).toEqual(before);
  });

  test("AliasMode credits need a Cloud account", () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), { cloudChat: () => undefined });
    expect(() => agent.start("hi")).toThrow("Sign in to AliasMode Cloud");
  });

  test("a signed-out Cloud scope refuses access", () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), { scope: () => undefined });
    expect(() => agent.list()).toThrow("Sign in");
  });

  test("account changes pause new runs", () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }));
    const resume = agent.pause();
    expect(() => agent.start("hi")).toThrow("paused");
    resume();
    expect(() => agent.start("hi")).not.toThrow();
  });
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("images", () => {
  test("attached images reach the model as image parts and stay on the saved message", async () => {
    const requests: AgentChatRequest[] = [];
    const { agent } = runner(async (request) => { requests.push(structuredClone(request)); return { message: { role: "assistant", content: "A cat." } }; });
    const started = agent.start("What is this?", [PNG]);
    const done = await settled(agent, started.id);
    expect(done.messages[0]).toEqual({ role: "user", content: "What is this?", images: [PNG] });
    expect(requests[0]!.messages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: PNG } }],
    });
    agent.send(started.id, "", [PNG, PNG]);
    const again = await settled(agent, started.id);
    expect(again.messages[2]).toEqual({ role: "user", content: "", images: [PNG, PNG] });
    expect((requests[1]!.messages[3] as any).content).toEqual([{ type: "image_url", image_url: { url: PNG } }, { type: "image_url", image_url: { url: PNG } }]);
  });

  test("a chat that starts with only an image is named Image, and text-only messages stay plain strings", async () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "ok" } }));
    expect(agent.start("", [PNG]).title).toBe("Image");
    expect(wireMessage({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
    expect(wireMessage({ role: "user", content: "hi", images: [] })).toEqual({ role: "user", content: "hi" });
  });

  test("refuses other files, too many images, oversized images and an empty message", () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "ok" } }));
    expect(() => agent.start("x", ["data:text/html;base64,PGI+"])).toThrow("PNG, JPEG, WebP or GIF");
    expect(() => agent.start("x", ["https://example.com/a.png"])).toThrow("PNG, JPEG, WebP or GIF");
    expect(() => agent.start("x", "nope")).toThrow(`up to ${AGENT_MAX_IMAGES} images`);
    expect(() => agent.start("x", Array(AGENT_MAX_IMAGES + 1).fill(PNG))).toThrow(`up to ${AGENT_MAX_IMAGES} images`);
    expect(() => agent.start("x", [`data:image/png;base64,${"A".repeat(AGENT_IMAGE_MAX_CHARS)}`])).toThrow("too large");
    expect(() => agent.start("  ", [])).toThrow("Write what the agent should do");
    expect(agent.list()).toHaveLength(0);
  });
});

describe("rename", () => {
  test("renames a chat without moving it in the history, and refuses an empty name", async () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "ok" } }));
    const done = await settled(agent, agent.start("Open profile A").id);
    const summary = agent.rename(done.id, `  Morning   routine ${"x".repeat(100)} `);
    expect(summary.title).toBe(`Morning routine ${"x".repeat(100)}`.slice(0, 80));
    expect(summary).not.toHaveProperty("messages");
    const saved = agent.get(done.id);
    expect(saved.title).toBe(summary.title);
    expect(saved.updatedAt).toBe(done.updatedAt);
    expect(saved.messages).toEqual(done.messages);
    expect(() => agent.rename(done.id, "   ")).toThrow("Enter a name");
    expect(() => agent.rename(done.id, 5)).toThrow("Enter a name");
    expect(() => agent.rename("not-a-uuid", "x")).toThrow("Unknown conversation");
  });

  test("a name given while the agent is working survives the end of the run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { agent } = runner(async () => { await gate; return { message: { role: "assistant", content: "Done." } }; });
    const started = agent.start("Long task");
    expect(agent.rename(started.id, "Renamed").status).toBe("running");
    expect(agent.list()[0]!.title).toBe("Renamed");
    release();
    const done = await settled(agent, started.id);
    expect(done.title).toBe("Renamed");
    expect(done.messages.at(-1)?.content).toBe("Done.");
  });
});

describe("voice input", () => {
  const audio = { audio: Buffer.from("speech").toString("base64"), mime: "audio/webm;codecs=opus", language: "zh-TW" };

  test("needs the user's own model server and a real recording", async () => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "ok" } }), { ownTranscribe: () => async () => "never" });
    await expect(agent.transcribe(audio)).rejects.toThrow("own model server");
    agent.saveProvider({ kind: "custom", name: "Local", baseUrl: "http://localhost:8000/v1", model: "m" });
    agent.saveSettings({ source: "own" });
    await expect(agent.transcribe({ ...audio, audio: "" })).rejects.toThrow("audio recording");
    await expect(agent.transcribe({ ...audio, mime: "text/html" })).rejects.toThrow("audio recording");
    await expect(agent.transcribe({ ...audio, audio: "A".repeat(Math.ceil(AGENT_AUDIO_MAX_BYTES / 3) * 4 + 4) })).rejects.toThrow("too long");
  });

  test("sends the recording to the saved speech model, whisper-1 by default", async () => {
    const seen: any[] = [];
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "ok" } }), {
      ownTranscribe: (settings) => async (recording) => { seen.push({ settings, recording }); return "  開啟設定檔 A \n"; },
    });
    const local = { kind: "custom", name: "Local", baseUrl: "http://localhost:8000/v1", model: "m" };
    const { provider } = agent.saveProvider({ ...local, apiKey: "k" });
    agent.saveSettings({ source: "own" });
    expect(await agent.transcribe(audio)).toBe("開啟設定檔 A");
    expect(seen[0].settings).toEqual({ baseUrl: "http://localhost:8000/v1", model: "whisper-1", apiKey: "k" });
    expect(seen[0].recording.mime).toBe("audio/webm");
    expect(seen[0].recording.language).toBe("zh-TW");
    expect(Buffer.from(seen[0].recording.bytes).toString()).toBe("speech");
    expect(agent.saveProvider({ ...local, id: provider.id, speechModel: " whisper-large-v3 " }).provider.speechModel).toBe("whisper-large-v3");
    await agent.transcribe(audio);
    expect(seen[1].settings.model).toBe("whisper-large-v3");
    for (const kind of ["gemini", "anthropic"]) {
      const { provider } = agent.saveProvider({ kind, model: "m", name: kind, apiKey: "fixture-api-key" });
      agent.saveSettings({ source: "own", activeProviderId: provider.id });
      await expect(agent.transcribe(audio)).rejects.toThrow("switch to OpenAI");
    }
    expect(seen).toHaveLength(2);
  });

  test("own model speech-to-text posts an OpenAI transcription form and names a missing endpoint", async () => {
    let form!: FormData;
    let headers!: Headers;
    const transcribe = ownModelTranscribe({ baseUrl: "http://localhost:8000/v1", model: "whisper-1", apiKey: "k" }, (async (url: string, init: RequestInit) => {
      expect(url).toBe("http://localhost:8000/v1/audio/transcriptions");
      form = init.body as FormData;
      headers = new Headers(init.headers);
      return Response.json({ text: "你好" });
    }) as unknown as typeof fetch);
    expect(await transcribe({ bytes: new TextEncoder().encode("speech"), mime: "audio/webm", language: "zh-TW" })).toBe("你好");
    expect(headers.get("authorization")).toBe("Bearer k");
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("zh");
    expect(form.get("prompt")).toBe("以下是繁體中文的句子。");
    const file = form.get("file") as File;
    expect(file.name).toBe("speech.webm");
    expect(await file.text()).toBe("speech");

    const english = ownModelTranscribe({ baseUrl: "http://x/v1", model: "m" }, (async (_url: string, init: RequestInit) => {
      form = init.body as FormData;
      return Response.json({ text: "hi" });
    }) as unknown as typeof fetch);
    await english({ bytes: new Uint8Array([1]), mime: "audio/mp4", language: "en-US" });
    expect(form.get("prompt")).toBeNull();
    expect((form.get("file") as File).name).toBe("speech.m4a");

    const down = ownModelTranscribe({ baseUrl: "http://x/v1", model: "m" }, (async () => { throw new Error("refused"); }) as unknown as typeof fetch);
    await expect(down({ bytes: new Uint8Array([1]), mime: "audio/webm" })).rejects.toThrow("did not answer");
  });
});

describe("compact", () => {
  test("drops old tool output once the transcript is large and keeps the latest results", () => {
    const messages: AgentMessage[] = [{ role: "user", content: "go" }];
    for (let i = 0; i < 10; i++) messages.push({ role: "tool", tool_call_id: String(i), content: "y".repeat(40_000) });
    compact(messages);
    const tools = messages.filter((message) => message.role === "tool");
    expect(tools.slice(0, -2).every((message) => message.content!.startsWith("[Older tool output"))).toBe(true);
    expect(tools.slice(-2).every((message) => message.content!.length === 40_000)).toBe(true);
    const small: AgentMessage[] = [{ role: "tool", tool_call_id: "1", content: "z".repeat(1000) }, { role: "tool", tool_call_id: "2", content: "z" }, { role: "tool", tool_call_id: "3", content: "z" }];
    compact(small);
    expect(small[0]!.content!.length).toBe(1000);
  });
});

describe("model providers", () => {
  test.each(["https://old.test/v1?api-version=1", "https://user:pass@old.test/v1", "old.test/v1", "broken JSON", "partial array"])(
    "settings remain repairable after reading %s", (sample) => {
      const { agent, root } = runner(async () => ({ message: { role: "assistant", content: "" } }));
      const path = join(root, "agent", "settings.json");
      mkdirSync(join(root, "agent"), { recursive: true });
      const apiKey = "legacy-fixture-key";
      const old = { source: "own", model: "old", apiKey, baseUrl: sample };
      const valid = { kind: "openai", id: crypto.randomUUID(), name: "Gateway", model: "old", apiKey, baseUrl: "https://old.test/v1", speechModel: "" };
      const raw = sample === "broken JSON" ? "{" : JSON.stringify(sample === "partial array"
        ? { source: "own", activeProviderId: valid.id, providers: [null, {}, { ...valid, model: 4 }, valid] } : old);
      writeFileSync(path, raw);
      const view = agent.settingsView();
      expect(readFileSync(path, "utf8")).toBe(raw);
      expect(view.providers.length).toBe(sample === "broken JSON" ? 0 : 1);
      if (sample === "partial array") expect(view.providers[0]).toMatchObject({ kind: "custom", baseUrl: valid.baseUrl, hasKey: true });
      else expect(view.source).toBe("aliasmode");
      const switched = agent.saveSettings({ source: "aliasmode" });
      const added = agent.saveProvider({ kind: "openai", name: "New", model: "chat", apiKey: "new-fixture-key" });
      expect(added.settings.providers.length).toBe(view.providers.length + 1);
      expect(JSON.stringify([view, switched, added])).not.toContain(apiKey);
      if (sample !== "broken JSON") expect(JSON.parse(readFileSync(path, "utf8")).providers[0].apiKey).toBe(apiKey);
      if (sample !== "partial array" && sample !== "broken JSON") {
        const migrated = view.providers[0]!;
        expect(migrated).toMatchObject({ kind: "custom", baseUrl: "", hasKey: true });
        const repair = { ...migrated, baseUrl: "https://fixed.test" };
        expect(() => agent.saveProvider(repair)).toThrow("Enter or clear the API key when changing the server origin");
        expect(agent.saveProvider({ ...repair, apiKey: "" }).provider.hasKey).toBe(false);
      }
    });

  test.each(["openai", "anthropic", "gemini"])("%s requires its official endpoint and a saved key", (kind) => {
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }));
    const input = { kind, name: "Work", model: "m" };
    expect(() => agent.saveProvider(input)).toThrow("Enter the API key");
    expect(() => agent.saveProvider({ ...input, baseUrl: "https://other.test", apiKey: "fixture-key" }))
      .toThrow("Built-in providers use their official server. Choose Custom for another URL");
    const { provider } = agent.saveProvider({ ...input, apiKey: "fixture-key" });
    expect(() => agent.saveProvider({ ...input, id: provider.id, apiKey: "" })).toThrow("Enter the API key");
    expect(agent.saveProvider({ ...input, id: provider.id }).provider.hasKey).toBe(true);
  });

  test.each([["ollama", false], ["v1", false], ["lm-studio", false], ["nine-char", true], ["LM-Studio", true]] as const)(
    "checks saved fields and model replies for %s (private: %s)", async (key, isPrivate) => {
    const reply = `running ${key}`;
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), {
      ownChat: (s) => ownModelChat(s, (async () => Response.json({ choices: [{ message: { role: "assistant", content: reply } }] })) as unknown as typeof fetch),
    });
    const local = { kind: "custom", name: "Local", baseUrl: "http://localhost/v1", model: "model" };
    agent.saveProvider({ ...local, apiKey: key });
    const add = () => agent.saveProvider({ ...local, name: reply });
    if (!isPrivate) expect(add().provider.name).toBe(reply);
    else expect(add).toThrow("Keep API keys in the API key field only");
    agent.saveSettings({ source: "own" });
    const done = await settled(agent, agent.start("hi").id);
    if (!isPrivate) expect(done.messages.at(-1)?.content).toBe(reply);
    else expect(done.error).toBe("Provider response contained private credentials");
  });

  test("adapts the real MCP and Playwright tool declarations without changing their source", async () => {
    const host = await connectInProcess({ disconnect() {}, enqueue() { throw Error("No runtime operations in schema test"); } });
    try {
      const { tools } = await host.client.listTools();
      const request: AgentChatRequest = { messages: [], tools: tools.map((t) => ({
        type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema },
      })) };
      const original = structuredClone(request.tools);
      expect(tools.some((t) => t.name.startsWith("browser_"))).toBe(true);
      for (const kind of ["openai", "anthropic", "gemini", "custom"] as const) {
        let sent!: AgentChatRequest["tools"];
        const chat = ownModelChat({ kind, baseUrl: "https://mock.test", model: "m" }, (async (_url, init) => {
          sent = JSON.parse(String(init?.body)).tools;
          return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
        }) as typeof fetch);
        await chat(request, new AbortController().signal);
        expect(sent.map((t) => t.function.name)).toEqual(original.map((t) => t.function.name));
        if (kind === "custom") expect(sent).toEqual(original);
        else {
          for (const { function: fn } of sent) for (const key of ["oneOf", "allOf", "anyOf", "not"]) expect(fn.parameters).not.toHaveProperty(key);
          const proxy = sent.find((t) => t.function.name === "aliasmode_profiles_replace_proxies")!;
          expect(proxy.function.description).toContain("exactly one of replacements or csv");
          expect(proxy.function.description).toContain("exactly one of profileId or username");
          if (kind === "gemini") {
            for (const key of ["$schema", "oneOf", "not", "additionalProperties", "exclusiveMinimum"]) {
              expect(JSON.stringify(sent)).not.toContain(`"${key}":`);
            }
          }
        }
        expect(request.tools).toEqual(original);
      }
    } finally {
      await host.close();
    }
  });

  test("resumes another model's tool history on Gemini without saving the synthetic signature", async () => {
    let count = 0;
    let sent!: AgentChatRequest;
    const { agent, root } = runner(async () => {
      if (count++) throw new Error("Interrupted");
      return { message: toolCall("first", "aliasmode_profiles_list") };
    }, { ownChat: (s) => ownModelChat(s, (async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { role: "assistant", content: "done" } }] });
    }) as typeof fetch) });
    const { id } = agent.start("hi");
    const before = await settled(agent, id);
    expect(before.status).toBe("error");
    agent.saveProvider({ kind: "gemini", name: "Gemini", model: "m", apiKey: "gemini-fixture" });
    agent.saveSettings({ source: "own" });
    agent.resume(id);
    expect((await settled(agent, id)).status).toBe("idle");
    expect(sent.messages.find((m) => m.role === "assistant")).toMatchObject({
      tool_calls: [{ extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } }],
    });
    const saved = JSON.parse(readFileSync(join(root, "agent", "local", "conversations", `${id}.json`), "utf8"));
    expect(saved.messages.slice(0, -1)).toEqual(before.messages);
  });

  test.each([
    ["text/plain", "404 page not found"], ["text/html", "<html>Not Found</html>"], ["text/plain", ""],
    ["application/json", '{"detail":"Not Found"}'], ["application/json", '{"message":"  "}'],
  ])("reports a missing transcription endpoint for 404 %s %j", async (type, body) => {
    const fail = (async () => new Response(body, { status: 404, headers: { "content-type": type } })) as unknown as typeof fetch;
    const transcribe = ownModelTranscribe({ baseUrl: "https://mock.test", model: "m" }, fail);
    await expect(transcribe({ bytes: new Uint8Array([1]), mime: "audio/webm" })).rejects.toMatchObject({
      status: 502, message: "Your model server has no speech-to-text endpoint",
    });
  });

  test.each([
    [{ error: { message: "no such model" } }, "no such model"], [{ error: "Unexpected endpoint" }, "Unexpected endpoint"],
    [{ error: { message: "" }, message: `unknown fixture-key ${"x".repeat(210)}` }, `unknown [REDACTED] ${"x".repeat(210)}`.slice(0, 200)],
  ] as const)("preserves transcription 404 details for %j", async (body, expected) => {
    const fail = (async () => Response.json(body, { status: 404 })) as unknown as typeof fetch;
    const transcribe = ownModelTranscribe({ baseUrl: "https://mock.test", model: "m", apiKey: "fixture-key" }, fail);
    await expect(transcribe({ bytes: new Uint8Array([1]), mime: "audio/webm" })).rejects.toMatchObject({
      status: 502, message: `Your model server answered 404: ${expected}`,
    });
  });

  test.each([["chat", 404], ["transcribe", 500]] as const)("preserves %s plain-text %i details", async (mode, status) => {
    const fail = (async () => new Response("unavailable", { status, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const s = { baseUrl: "https://mock.test", model: "m" };
    const promise = mode === "chat" ? ownModelChat(s, fail)({ messages: [], tools: [] }, new AbortController().signal)
      : ownModelTranscribe(s, fail)({ bytes: new Uint8Array([1]), mime: "audio/webm" });
    await expect(promise).rejects.toMatchObject({ status: 502, message: `Your model server answered ${status}: unavailable` });
  });

  test.each(["chat", "transcribe"])("%s reports redacted and truncated upstream details", async (mode) => {
    for (const [key, message, expected] of [
      ["fixture-secret", `Invalid fixture-secret ${"a".repeat(300)}`, `: ${("Invalid [REDACTED] " + "a".repeat(300)).slice(0, 200)}`],
      ["v1", "Invalid API key: v1", ""], ["v1", "quota exceeded", ": quota exceeded"], ["long-fixture", "", ""],
    ] as const) {
      const fail = (async () => Response.json({ error: { message } }, { status: 429 })) as unknown as typeof fetch;
      const s = { baseUrl: "https://mock.test", apiKey: key, model: "m" };
      const promise = mode === "chat" ? ownModelChat(s, fail)({ messages: [], tools: [] }, new AbortController().signal)
        : ownModelTranscribe(s, fail)({ bytes: new Uint8Array([1]), mime: "audio/webm" });
      await expect(promise).rejects.toHaveProperty("message", `Your model server answered 429${expected}`);
    }
  });

  test("own model posts OpenAI chat completions with the key", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const chat = ownModelChat({ baseUrl: "http://localhost:11434/v1", model: "qwen3", apiKey: "k" }, (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ choices: [{ message: { role: "assistant", content: "hello" } }] });
    }) as typeof fetch);
    const result = await chat({ messages: [{ role: "user", content: "hi" }], tools: [] }, new AbortController().signal);
    expect(result.message.content).toBe("hello");
    expect(seen!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(new Headers(seen!.init.headers).get("authorization")).toBe("Bearer k");
    expect(JSON.parse(String(seen!.init.body)).model).toBe("qwen3");
  });

  test("upstream errors never echo the provider key into conversations or logs", async () => {
    const logs: string[] = [];
    const key = "fake-private-value";
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), {
      ownChat: (s) => ownModelChat(s, (async () => Response.json({ error: { message: key } }, { status: 404 })) as unknown as typeof fetch),
      log: (s) => logs.push(s),
    });
    agent.saveProvider({ kind: "openai", name: "Work", model: "m", apiKey: key });
    agent.saveSettings({ source: "own" });
    const result = await settled(agent, agent.start("Hi").id);
    expect(result.error).toContain("404");
    expect(JSON.stringify([result, logs, agent.list()])).not.toContain(key);
  });

  test.each([
    ["openai", "https://api.openai.com/v1"], ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai"],
    ["anthropic", "https://api.anthropic.com/v1"], ["custom", "http://localhost:4567/v1"],
  ])("%s posts images, tools and tool results with the saved credentials", async (kind, baseUrl) => {
    const requests: AgentChatRequest[] = [];
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "" } }), {
      ownChat: (s) => ownModelChat(s, (async (url, init) => {
        expect(String(url)).toBe(`${baseUrl}/chat/completions`);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-fixture-key");
        requests.push(JSON.parse(String(init?.body)));
        const message = toolCall("t", "aliasmode_profiles_list");
        if (kind === "gemini") message.tool_calls![0]!.extra_content = { google: { thought_signature: "opaque" } };
        return Response.json({ choices: [{ message: requests.length === 1 ? message : { role: "assistant", content: "done" } }] });
      }) as typeof fetch),
    });
    agent.saveProvider({ kind, name: "Test", model: "m", apiKey: "test-fixture-key", ...(kind === "custom" ? { baseUrl } : {}) });
    agent.saveSettings({ source: "own" });
    const image = "data:image/png;base64,AAAA";
    expect((await settled(agent, agent.start("hi", [image]).id)).messages.at(-1)?.content).toBe("done");
    expect(requests[0]!.messages.at(-1)?.content).toContainEqual({ type: "image_url", image_url: { url: image } });
    expect(requests[0]!.tools.some((t) => t.function.name === "aliasmode_profiles_list")).toBe(true);
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "t" });
    if (kind === "gemini") expect(requests[1]!.messages.at(-2)).toMatchObject({ tool_calls: [{ extra_content: { google: { thought_signature: "opaque" } } }] });
  });

  test.each(["switch", "delete"])("a provider %s only affects the next turn", async (change) => {
    const started = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
    const used: string[] = [];
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "cloud" } }), {
      ownChat: (s) => async () => {
        used.push(s.model);
        if (used.length === 1) {
          started.resolve();
          await unblock.promise;
          return { message: toolCall("t", "aliasmode_profiles_list") };
        }
        return { message: { role: "assistant", content: "ok" } };
      },
    });
    const a = agent.saveProvider({ kind: "openai", name: "A", model: "a", apiKey: "fixture-a" }).provider;
    const b = agent.saveProvider({ kind: "openai", name: "B", model: "b", apiKey: "fixture-b" }).provider;
    agent.saveSettings({ source: "own", activeProviderId: a.id });
    const { id } = agent.start("one");
    await started.promise;
    if (change === "switch") agent.saveSettings({ source: "own", activeProviderId: b.id });
    else agent.deleteProvider(a.id);
    unblock.resolve();
    await settled(agent, id);
    agent.send(id, "two");
    await settled(agent, id);
    expect(used).toEqual(["a", "a", "b"]);
  });
});

describe("McpHelperSession", () => {
  test("initializes, lists tools and returns text results", async () => {
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const m = JSON.parse(line);
        if (m.id === undefined) return;
        const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "t", version: "1" } }
          : m.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "hi " + m.params.arguments.who }, { type: "image", data: "" }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
      });`;
    const session = new McpHelperSession(() => spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] }));
    expect((await session.listTools()).map((tool) => tool.name)).toEqual(["echo"]);
    expect(await session.callTool("echo", { who: "you" })).toBe("hi you\n[image omitted]");
    session.close();
  });
});

describe("agent UI routes", () => {
  test("manages providers without exposing keys or transferring them to a new origin", async () => {
    const { handleUiRequest } = await import("./ui.ts");
    const { agent, root } = runner(async () => ({ message: { role: "assistant", content: "" } }));
    const key = "fixture-private-key";
    async function request(method: string, path: string, body?: unknown, status = 200) {
      const response = await handleUiRequest(new Request(`http://127.0.0.1/ui/api/agent${path}`, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }), {} as any, {} as any, null, { agent });
      const text = await response!.text();
      expect(text).not.toContain(key);
      expect(response!.status).toBe(status);
      expect(JSON.parse(text).ok).toBe(status === 200);
      return JSON.parse(text);
    }
    const first = { kind: "custom", name: "First", model: "m", baseUrl: "https://one.test/v1/" };
    const { provider: a } = await request("POST", "/providers", { ...first, apiKey: key });
    const update = { ...first, id: a.id, baseUrl: "https://one.test/v2/" };
    await request("POST", "/providers", { ...update, name: key }, 400);
    expect((await request("POST", "/providers", update)).provider).toMatchObject({ hasKey: true, baseUrl: "https://one.test/v2" });
    for (const baseUrl of ["http://one.test/v2", "https://two.test/v2", "https://one.test:444/v2"]) {
      await request("POST", "/providers", { ...update, baseUrl }, 400);
    }
    const disk = () => JSON.parse(readFileSync(join(root, "agent", "settings.json"), "utf8"));
    expect(disk().providers[0]).toMatchObject({ baseUrl: "https://one.test/v2", apiKey: key });
    expect((await request("POST", "/providers", { ...update, baseUrl: "https://two.test", apiKey: "" })).provider.hasKey).toBe(false);
    expect(disk().providers[0].apiKey).toBeUndefined();
    const { provider: b } = await request("POST", "/providers", { kind: "openai", name: "Second", model: "m", apiKey: key });
    await request("POST", "/settings", { source: "own", activeProviderId: b.id });
    expect((await request("GET", "")).settings.activeProviderId).toBe(b.id);
    expect((await request("DELETE", `/providers/${b.id}`)).settings).toMatchObject({ source: "own", activeProviderId: a.id });
    expect((await request("DELETE", `/providers/${a.id}`)).settings).toEqual({ source: "aliasmode", activeProviderId: null, providers: [] });
    await request("DELETE", `/providers/${a.id}`, undefined, 404);
  });

  test("require the desktop nonce and trusted origin", async () => {
    const { handleUiRequest } = await import("./ui.ts");
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "Hello." } }));
    const nonce = "b".repeat(64);
    const options = { scripts: { nonce } as any, agent };
    for (const [method, path] of [["GET", ""], ["GET", "/usage"], ["POST", "/settings"], ["POST", "/providers"], ["DELETE", "/providers/x"], ["POST", "/conversations"], ["GET", "/conversations/x"], ["POST", "/conversations/x/stop"], ["POST", "/conversations/x/title"], ["POST", "/transcribe"], ["DELETE", "/conversations/x"]]) {
      const response = await handleUiRequest(new Request(`http://127.0.0.1/ui/api/agent${path}`, { method }), {} as any, {} as any, null, options);
      expect(response?.status).toBe(401);
    }
    const foreign = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent", {
      headers: { authorization: `Bearer ${nonce}`, origin: "https://foreign.test" },
    }), {} as any, {} as any, null, options);
    expect(foreign?.status).toBe(403);
    const started = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent/conversations", {
      method: "POST", headers: { authorization: `Bearer ${nonce}`, "content-type": "application/json" }, body: JSON.stringify({ prompt: "Say hello" }),
    }), {} as any, {} as any, null, options);
    expect(started?.status).toBe(200);
    const { conversation } = await started!.json() as any;
    expect((await settled(agent, conversation.id)).messages.at(-1)?.content).toBe("Hello.");
    const listed = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent", { headers: { authorization: `Bearer ${nonce}` } }), {} as any, {} as any, null, options);
    expect(((await listed!.json()) as any).conversations).toHaveLength(1);
    const renamed = await handleUiRequest(new Request(`http://127.0.0.1/ui/api/agent/conversations/${conversation.id}/title`, {
      method: "POST", headers: { authorization: `Bearer ${nonce}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Greeting" }),
    }), {} as any, {} as any, null, options);
    expect(((await renamed!.json()) as any).conversation.title).toBe("Greeting");
    const noSpeech = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent/transcribe", {
      method: "POST", headers: { authorization: `Bearer ${nonce}`, "content-type": "application/json" }, body: JSON.stringify({ audio: "AAAA", mime: "audio/webm" }),
    }), {} as any, {} as any, null, options);
    expect(noSpeech?.status).toBe(400);
    expect(((await noSpeech!.json()) as any).error).toContain("own model server");
    const missing = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent/conversations/not-a-uuid", { headers: { authorization: `Bearer ${nonce}` } }), {} as any, {} as any, null, options);
    expect(missing?.status).toBe(404);
  });

  test("a source checkout (no desktop capability) needs no nonce but still refuses other origins", async () => {
    const { handleUiRequest } = await import("./ui.ts");
    const { agent } = runner(async () => ({ message: { role: "assistant", content: "Hi." } }));
    const listed = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent"), {} as any, {} as any, null, { agent });
    expect(listed?.status).toBe(200);
    const foreign = await handleUiRequest(new Request("http://127.0.0.1/ui/api/agent/conversations", {
      method: "POST", headers: { origin: "https://foreign.test", "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }),
    }), {} as any, {} as any, null, { agent });
    expect(foreign?.status).toBe(403);
  });
});
