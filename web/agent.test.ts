import { expect, test } from "bun:test";
import {
  HISTORY_WIDTH, SETTINGS_ERRORS, activeProvider, agentErrorText, agentTurns, appendDictation, clampHistoryWidth, clip, describeStep,
  fitWithin, formatMicroUsd, groupConversations, hasSpeechEndpoint, historyWidthForKey, historyWidthMax, parseHistoryWidth,
  providerFieldsReady, providerKeyRequired, providerNameForKind, settingsChoice, toolLabel,
} from "./agent.tsx";
import zhTW from "./locales/zh-TW.json";
import { translate } from "./i18n.tsx";
import { parseInline, parseMarkdown, safeHref, type MdBlock } from "./markdown.tsx";

test("micro-USD shows dollars and cents, and a tiny charge as <$0.01", () => {
  expect(formatMicroUsd(500_000)).toBe("$0.50");
  expect(formatMicroUsd(320_000)).toBe("$0.32");
  expect(formatMicroUsd(0)).toBe("$0.00");
  expect(formatMicroUsd(1_200)).toBe("<$0.01");
  expect(formatMicroUsd(12_400_000)).toBe("$12.40");
});

test("tool names read as short words, and long step text is cut", () => {
  expect(toolLabel("browser_navigate")).toBe("Navigate");
  expect(toolLabel("aliasmode_profiles_list")).toBe("Profiles list");
  expect(toolLabel("aliasmode_browser_open")).toBe("Open");
  expect(clip("x".repeat(2100)).length).toBe(2001);
  expect(clip("short")).toBe("short");
});

test("each user message is followed by one agent turn holding its steps, results and text", () => {
  const turns = agentTurns([
    { role: "user", content: "Open A" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "browser_navigate", arguments: "{\"url\":\"https://example.com\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    { role: "assistant", content: "Done.\nIt shows Example Domain." },
    { role: "user", content: "Thanks" },
  ]);
  expect(turns).toEqual([
    { role: "user", text: "Open A" },
    { role: "agent", steps: [{ id: "c1", name: "browser_navigate", args: "{\"url\":\"https://example.com\"}", result: "ok" }], texts: ["Done.\nIt shows Example Domain."] },
    { role: "user", text: "Thanks" },
  ]);
});

test("a user message keeps its attached images in the turn", () => {
  expect(agentTurns([
    { role: "user", content: "What is this?", images: ["data:image/png;base64,AAAA"] },
    { role: "assistant", content: "A cat." },
    { role: "user", content: "", images: [] },
  ])).toEqual([
    { role: "user", text: "What is this?", images: ["data:image/png;base64,AAAA"] },
    { role: "agent", steps: [], texts: ["A cat."] },
    { role: "user", text: "" },
  ]);
});

test("attached images are scaled down to fit, never up", () => {
  expect(fitWithin(3136, 1568, 1568)).toEqual({ width: 1568, height: 784 });
  expect(fitWithin(1000, 4000, 1568)).toEqual({ width: 392, height: 1568 });
  expect(fitWithin(640, 480, 1568)).toEqual({ width: 640, height: 480 });
  expect(fitWithin(5000, 1, 1568)).toEqual({ width: 1568, height: 1 });
});

test("dictated text is added after the draft, with a space only between Latin words", () => {
  expect(appendDictation("", " open profile A ")).toBe("open profile A");
  expect(appendDictation("Open profile A", "then close it")).toBe("Open profile A then close it");
  expect(appendDictation("Open profile A ", "then close it")).toBe("Open profile A then close it");
  expect(appendDictation("開啟環境 A", "然後關閉")).toBe("開啟環境 A然後關閉");
  expect(appendDictation("開啟環境", "然後關閉")).toBe("開啟環境然後關閉");
  expect(appendDictation("keep", "   ")).toBe("keep");
});

test("tool steps read as friendly past-tense lines with an icon", () => {
  const t = (source: string, values?: Record<string, string | number>) => translate({ "en-US": {} }, "en-US", source, values);
  expect(describeStep({ name: "aliasmode_profiles_list", args: "{}" }, t)).toEqual({ label: "Listed profiles", icon: "list" });
  expect(describeStep({ name: "aliasmode_browser_open", args: "{\"profileId\":\"x\"}" }, t).label).toBe("Opened profile");
  expect(describeStep({ name: "browser_navigate", args: "{\"url\":\"https://www.example.com/a?b\"}" }, t)).toEqual({ label: "Opened example.com", icon: "globe" });
  expect(describeStep({ name: "browser_navigate", args: "{\"url\":\"not a url\"}" }, t).label).toBe("Opened a page");
  expect(describeStep({ name: "browser_snapshot", args: "" }, t).label).toBe("Read the page");
  expect(describeStep({ name: "browser_click", args: "{\"element\":\"Post button\"}" }, t).label).toBe("Clicked Post button");
  expect(describeStep({ name: "aliasmode_profile_create", args: "{\"name\":\"Shop 3\"}" }, t).label).toBe("Created profile Shop 3");
  expect(describeStep({ name: "browser_type", args: "{broken" }, t).label).toBe("Typed");
  expect(describeStep({ name: "custom_tool_thing", args: "{}" }, t)).toEqual({ label: "Custom tool thing", icon: "tool" });
});

test("chats group into Today, Previous 7 days and Older", () => {
  const now = new Date(2026, 10, 15, 12, 0);
  const at = (days: number) => new Date(2026, 10, 15 - days, 11).toISOString();
  const groups = groupConversations([
    { id: "a", updatedAt: at(0) }, { id: "b", updatedAt: at(1) }, { id: "c", updatedAt: at(6) }, { id: "d", updatedAt: at(30) },
  ], now);
  expect(groups.map((group) => [group.label, group.items.map((item) => item.id)])).toEqual([
    ["Today", ["a"]], ["Previous 7 days", ["b", "c"]], ["Older", ["d"]],
  ]);
  expect(groupConversations([], now)).toEqual([]);
});

test("markdown: paragraphs, headings, emphasis, inline code and line breaks", () => {
  expect(parseMarkdown("# Title\n\nSome **bold**, *it*, _em_, ~~old~~ and `code`.\nNext line")).toEqual([
    { type: "h", level: 1, children: [{ type: "text", text: "Title" }] },
    { type: "p", children: [
      { type: "text", text: "Some " }, { type: "strong", children: [{ type: "text", text: "bold" }] },
      { type: "text", text: ", " }, { type: "em", children: [{ type: "text", text: "it" }] },
      { type: "text", text: ", " }, { type: "em", children: [{ type: "text", text: "em" }] },
      { type: "text", text: ", " }, { type: "del", children: [{ type: "text", text: "old" }] },
      { type: "text", text: " and " }, { type: "code", text: "code" }, { type: "text", text: "." },
      { type: "br" }, { type: "text", text: "Next line" },
    ] },
  ]);
  // Snake case and stray asterisks stay text.
  expect(parseMarkdown("call aliasmode_browser_open with 2 * 3")).toEqual([
    { type: "p", children: [{ type: "text", text: "call aliasmode_browser_open with 2 * 3" }] },
  ]);
});

test("markdown: fenced code keeps its text and language", () => {
  expect(parseMarkdown("Before\n```js\nconst a = 1;\n\n**not bold**\n```\nAfter")).toEqual([
    { type: "p", children: [{ type: "text", text: "Before" }] },
    { type: "code", lang: "js", text: "const a = 1;\n\n**not bold**" },
    { type: "p", children: [{ type: "text", text: "After" }] },
  ]);
});

test("markdown: ordered, unordered and nested lists", () => {
  const text = (value: string): MdBlock[] => [{ type: "p", children: [{ type: "text", text: value }] }];
  expect(parseMarkdown("1. One\n2. Two\n   - a\n   - b\n\n3. Three\n\n- x\n- y")).toEqual([
    { type: "list", ordered: true, start: 1, items: [
      text("One"),
      [...text("Two"), { type: "list", ordered: false, start: 1, items: [text("a"), text("b")] }],
      text("Three"),
    ] },
    { type: "list", ordered: false, start: 1, items: [text("x"), text("y")] },
  ]);
  expect(parseMarkdown("3) Third")[0]).toMatchObject({ type: "list", ordered: true, start: 3 });
});

test("markdown: GFM tables with alignment, quotes and rules", () => {
  expect(parseMarkdown("| Profile | IP | Ok |\n|:--|--:|:-:|\n| A | `1.2.3.4` | yes |\n| B \\| C | 5.6.7.8 |")).toEqual([
    { type: "table", align: ["left", "right", "center"],
      head: [[{ type: "text", text: "Profile" }], [{ type: "text", text: "IP" }], [{ type: "text", text: "Ok" }]],
      rows: [
        [[{ type: "text", text: "A" }], [{ type: "code", text: "1.2.3.4" }], [{ type: "text", text: "yes" }]],
        [[{ type: "text", text: "B | C" }], [{ type: "text", text: "5.6.7.8" }], []],
      ] },
  ]);
  expect(parseMarkdown("> quoted\n\n---")).toEqual([
    { type: "quote", children: [{ type: "p", children: [{ type: "text", text: "quoted" }] }] },
    { type: "hr" },
  ]);
  // A lone pipe is not a table.
  expect(parseMarkdown("a | b")[0]!.type).toBe("p");
});

test("markdown: only web and mail links become links", () => {
  expect(parseInline("[site](https://example.com) and https://x.com/home. [bad](javascript:alert(1)) <mailto:a@b.co>")).toEqual([
    { type: "link", href: "https://example.com", children: [{ type: "text", text: "site" }] },
    { type: "text", text: " and " },
    { type: "link", href: "https://x.com/home", children: [{ type: "text", text: "https://x.com/home" }] },
    { type: "text", text: ". bad) " },
    { type: "link", href: "mailto:a@b.co", children: [{ type: "text", text: "mailto:a@b.co" }] },
  ]);
  expect(safeHref("javascript:alert(1)")).toBeNull();
  expect(safeHref("data:text/html,x")).toBeNull();
  expect(safeHref("www.example.com")).toBe("https://www.example.com");
});

test("the chat list width stays between 200px and 480px, and within half the agent page", () => {
  expect(historyWidthMax(1600)).toBe(480);
  expect(historyWidthMax(700)).toBe(350);
  // An 800px window with the app sidebar leaves a page of about 580px: the chat keeps half of it.
  expect(historyWidthMax(580)).toBe(290);
  expect(clampHistoryWidth(400, 580)).toBe(290);
  expect(580 - clampHistoryWidth(480, 580)).toBeGreaterThanOrEqual(290);
  // A page too narrow for both limits keeps the minimum, so the list never collapses.
  expect(historyWidthMax(300)).toBe(200);
  expect(clampHistoryWidth(100, 1600)).toBe(200);
  expect(clampHistoryWidth(900, 1600)).toBe(480);
  expect(clampHistoryWidth(420, 700)).toBe(350);
  expect(clampHistoryWidth(300.6, 1600)).toBe(301);
  expect(clampHistoryWidth(Number.NaN, 1600)).toBe(HISTORY_WIDTH.initial);
});

test("a stored chat list width that is missing or invalid falls back to 252px", () => {
  expect(parseHistoryWidth("320")).toBe(320);
  expect(parseHistoryWidth(" 320 ")).toBe(320);
  for (const stored of [null, "", "abc", "12.5", "-300", "1e3", "199", "481", "Infinity"]) expect(parseHistoryWidth(stored)).toBe(252);
});

test("separator keys move the chat list width in steps, to either end, or back to the default", () => {
  const key = (name: string) => ({ key: name });
  expect(historyWidthForKey(key("ArrowLeft"), 300, 1600)).toBe(284);
  expect(historyWidthForKey(key("ArrowRight"), 300, 1600)).toBe(316);
  expect(historyWidthForKey(key("ArrowLeft"), 205, 1600)).toBe(200);
  expect(historyWidthForKey(key("ArrowRight"), 470, 1600)).toBe(480);
  expect(historyWidthForKey(key("ArrowRight"), 284, 580)).toBe(290);
  expect(historyWidthForKey(key("Home"), 300, 1600)).toBe(200);
  expect(historyWidthForKey(key("End"), 300, 1600)).toBe(480);
  expect(historyWidthForKey(key("End"), 250, 580)).toBe(290);
  expect(historyWidthForKey(key("Enter"), 400, 1600)).toBe(252);
  expect(historyWidthForKey({ key: "ArrowRight", shiftKey: true } as { key: string }, 300, 1600)).toBe(316);
  expect(historyWidthForKey(key("ArrowUp"), 300, 1600)).toBeNull();
  expect(historyWidthForKey(key("a"), 300, 1600)).toBeNull();
});

test("separator keys with Alt, Ctrl or Meta are left to the browser", () => {
  for (const name of ["ArrowLeft", "ArrowRight", "Home", "End", "Enter"]) {
    expect(historyWidthForKey({ key: name, altKey: true }, 300, 1600)).toBeNull();
    expect(historyWidthForKey({ key: name, ctrlKey: true }, 300, 1600)).toBeNull();
    expect(historyWidthForKey({ key: name, metaKey: true }, 300, 1600)).toBeNull();
  }
});

test("the provider name follows the kind until the user types a name of their own", () => {
  expect(providerNameForKind("OpenAI", "openai", "gemini")).toBe("Gemini");
  expect(providerNameForKind("", "openai", "anthropic")).toBe("Claude");
  expect(providerNameForKind("OpenAI", "openai", "custom")).toBe("");
  expect(providerNameForKind("Work account", "openai", "gemini")).toBe("Work account");
  // Another preset typed by hand is the user's own choice too.
  expect(providerNameForKind("Gemini", "openai", "anthropic")).toBe("Gemini");
});

test("the active provider counts only for your own model, and voice input needs an OpenAI-style endpoint", () => {
  const providers = [
    { id: "a", kind: "openai" as const, name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", hasKey: true, speechModel: "" },
    { id: "b", kind: "gemini" as const, name: "Gemini", baseUrl: "https://example.com", model: "gemini-2.5-flash", hasKey: false, speechModel: "" },
  ];
  expect(activeProvider(null)).toBeNull();
  expect(activeProvider({ source: "aliasmode", providers, activeProviderId: "a" })).toBeNull();
  expect(activeProvider({ source: "own", providers, activeProviderId: "b" })?.id).toBe("b");
  expect(activeProvider({ source: "own", providers, activeProviderId: "gone" })).toBeNull();
  expect(["openai", "gemini", "anthropic", "custom"].map((kind) => hasSpeechEndpoint(kind as never))).toEqual([true, false, false, true]);
});

const view = (source: "aliasmode" | "own", activeProviderId: string | null) => ({ source, activeProviderId, providers: [] });

test("the model menu picks what the saved settings use, including after the provider in use is deleted", () => {
  expect(settingsChoice(view("own", "b"))).toBe("b");
  expect(settingsChoice(view("aliasmode", "b"))).toBe("aliasmode");
  // The backend's answer to deleting the only provider: back to AliasMode AI.
  expect(settingsChoice(view("aliasmode", null))).toBe("aliasmode");
  expect(settingsChoice(view("own", null))).toBe("aliasmode");
});

test("a provider needs a name, a model, a custom URL, and for built-in kinds a key", () => {
  const draft = { kind: "openai" as const, name: "OpenAI", model: "gpt-4.1", baseUrl: "" };
  expect(providerFieldsReady(draft)).toBe(true);
  expect(providerFieldsReady({ ...draft, name: " " })).toBe(false);
  expect(providerFieldsReady({ ...draft, model: "" })).toBe(false);
  expect(providerFieldsReady({ ...draft, kind: "custom" })).toBe(false);
  expect(providerFieldsReady({ ...draft, kind: "custom", baseUrl: "http://localhost:11434/v1" })).toBe(true);

  for (const kind of ["openai", "gemini", "anthropic"] as const) {
    expect(providerKeyRequired(kind, "", null)).toBe(true);
    expect(providerKeyRequired(kind, "  ", null)).toBe(true);
    expect(providerKeyRequired(kind, "sk-test", null)).toBe(false);
    expect(providerKeyRequired(kind, "", { kind, hasKey: true })).toBe(false);
    expect(providerKeyRequired(kind, "", { kind, hasKey: false })).toBe(true);
  }
  // The key saved for one server is not reused for another kind's server.
  expect(providerKeyRequired("gemini", "", { kind: "openai", hasKey: true })).toBe(true);
  expect(providerKeyRequired("openai", "", { kind: "custom", hasKey: true })).toBe(true);
  expect(providerKeyRequired("custom", "", null)).toBe(false);
  expect(providerKeyRequired("custom", "", { kind: "openai", hasKey: true })).toBe(false);
});

test("backend errors show in the UI language, with the model server's own detail as sent", () => {
  const taiwan = zhTW as Record<string, string>;
  const t = (source: string, values?: Record<string, string | number>) => translate({ "en-US": {}, "zh-TW": taiwan }, "zh-TW", source, values);
  for (const message of SETTINGS_ERRORS) {
    expect(Object.hasOwn(taiwan, message)).toBe(true);
    expect(agentErrorText(message, t)).toBe(taiwan[message]!);
  }
  expect(agentErrorText("Enter the API key", t)).toBe("請輸入 API 金鑰");
  expect(agentErrorText("Your model server answered 429", t)).toBe("模型伺服器回應 429");
  expect(agentErrorText("Your model server answered 401: Invalid [REDACTED] {status}", t)).toBe("模型伺服器回應 401：Invalid [REDACTED] {status}");
  expect(agentErrorText("Your model server answered 500: line one\nline two", t)).toBe("模型伺服器回應 500：line one\nline two");
  // Unknown messages, and look-alikes, are left as they are.
  expect(agentErrorText("Your model server answered later", t)).toBe("Your model server answered later");
  expect(agentErrorText("Something else broke", t)).toBe("Something else broke");
  expect(agentErrorText("麥克風存取遭拒。", t)).toBe("麥克風存取遭拒。");
});
