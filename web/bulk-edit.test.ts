import { expect, test } from "bun:test";
import { bulkEditErrors, bulkEditFields, parseTags } from "./bulk-edit.tsx";

const chrome = { engine: "chromium" as const, tags: ["US", "warm"], notes: "first" };

test("only the ticked fields are saved", () => {
  expect(bulkEditFields({}, chrome, 0)).toEqual({});
  expect(bulkEditFields({ platform: "x.com" }, chrome, 0)).toEqual({ platform: "x.com" });
  expect(bulkEditFields({ timezone: "", locale: "", cores: "" }, chrome, 0)).toEqual({ timezone: "", locale: "", cores: "" });
  expect(bulkEditFields({ blockMedia: false }, chrome, 0)).toEqual({ blockMedia: false });
});

test("names count up in list order and keep the leading zeros", () => {
  expect([0, 1, 9].map((index) => bulkEditFields({ name: { prefix: "shop-", start: "001" } }, chrome, index).name)).toEqual(["shop-001", "shop-002", "shop-010"]);
  expect(bulkEditFields({ name: { prefix: "", start: "99" } }, chrome, 1).name).toBe("100");
});

test("tags and notes start from what each profile has", () => {
  const tags = (mode: "add" | "remove" | "replace", text: string) => bulkEditFields({ tags: { mode, text } }, chrome, 0).tags;
  expect(tags("add", "us, new")).toEqual(["US", "warm", "new"]);
  expect(tags("remove", "us")).toEqual(["warm"]);
  expect(tags("replace", "a，b、A")).toEqual(["a", "b"]);
  expect(tags("replace", "")).toEqual([]);
  expect(bulkEditFields({ notes: { mode: "append", text: " second " } }, chrome, 0).notes).toBe("first\nsecond");
  expect(bulkEditFields({ notes: { mode: "append", text: "second" } }, { ...chrome, notes: undefined }, 0).notes).toBe("second");
  expect(bulkEditFields({ notes: { mode: "replace", text: "" } }, chrome, 0).notes).toBe("");
  expect(parseTags(" , ")).toEqual([]);
});

test("Firefox keeps its operating system and a mobile persona keeps its fingerprint", () => {
  const edit = { platformOs: "macos", cores: "8", platform: "x.com" };
  expect(bulkEditFields(edit, { ...chrome, engine: "firefox" }, 0)).toEqual({ cores: "8", platform: "x.com" });
  expect(bulkEditFields(edit, { ...chrome, mobilePersona: true }, 0)).toEqual({ platform: "x.com" });
});

test("a value the server refuses is found before anything is saved", () => {
  expect(bulkEditErrors({ name: { prefix: "a", start: "x" }, tags: { mode: "add", text: " " }, notes: { mode: "append", text: "" }, timezone: "Mars/Base", locale: "!!", resolution: "", cores: "0" }))
    .toEqual(["name", "tags", "notes", "timezone", "locale", "resolution", "cores"]);
  expect(bulkEditErrors({ name: { prefix: "", start: "1" }, tags: { mode: "replace", text: "" }, notes: { mode: "replace", text: "" }, timezone: "", locale: "", resolution: "1920x1080", cores: "" })).toEqual([]);
  expect(bulkEditErrors({ timezone: "Asia/Taipei", locale: "zh-TW", cores: "16" })).toEqual([]);
});
