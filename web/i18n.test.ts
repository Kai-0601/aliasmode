import { test, expect } from "bun:test";
import { availableLanguages, detectLanguage, languageNativeName, translate } from "./i18n.tsx";
import enUS from "./locales/en-US.json";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";

const tables = {
  "en-US": enUS as Record<string, string>,
  "zh-CN": zhCN as Record<string, string>,
};

// Keys are the English source strings, so en-US only carries the keys whose
// value differs from the key. Every translated key must still exist in the UI
// source, or the translation is dead.
test("every zh-CN key is an English string used in the web source", async () => {
  const sources = await Promise.all(
    ["app.tsx", "proxies.tsx", "scripts.tsx", "trash.tsx", "proxy-offer.tsx", "store.tsx", "services.tsx", "agent.tsx", "support.tsx", "markdown.tsx", "desktop-update-result.ts"]
      .map((file) => Bun.file(new URL(`./${file}`, import.meta.url)).text()),
  );
  const source = sources.join("\n");
  const stale = Object.keys(tables["zh-CN"]).filter((key) => !key.startsWith("language.") && !source.includes(key));
  expect(stale).toEqual([]);
});

const placeholders = (text: string) => (text.match(/\{\{?\w+\}?\}/g) ?? []).sort();

test("zh-TW translates every string the web source passes to t(), with the same placeholders", async () => {
  const taiwan = zhTW as Record<string, string>;
  expect(Object.keys(tables["zh-CN"]).filter((key) => !Object.hasOwn(taiwan, key))).toEqual([]);
  const files = ["app.tsx", "proxies.tsx", "scripts.tsx", "trash.tsx", "proxy-offer.tsx", "store.tsx", "services.tsx", "agent.tsx", "support.tsx", "markdown.tsx", "desktop-update-result.ts"];
  const source = (await Promise.all(files.map((file) => Bun.file(new URL(`./${file}`, import.meta.url)).text()))).join("\n");
  const literals = [...source.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`) as string);
  expect(literals.length).toBeGreaterThan(1000);
  expect([...new Set(literals)].filter((key) => !Object.hasOwn(taiwan, key))).toEqual([]);
  expect(Object.keys(taiwan).filter((key) => !key.startsWith("language.") && !source.includes(key))).toEqual([]);
  expect(Object.entries(taiwan).filter(([key, value]) => !key.startsWith("language.") && placeholders(key).join() !== placeholders(value).join()).map(([key]) => key)).toEqual([]);
  // Taiwan wording, not converted mainland terms.
  const mainland = /[“”]|賬|訪問|本地|回收站|充值|郵箱|默認|設置|信息|軟件|網絡|服務器|文件夾|登錄|支持按|應用店/;
  expect(Object.entries(taiwan).filter(([, value]) => mainland.test(value)).map(([key]) => key)).toEqual([]);
  expect(languageNativeName("zh-TW")).toBe("繁體中文（台灣）");
  expect(translate({ "en-US": enUS as Record<string, string>, "zh-TW": taiwan }, "zh-TW", "Rename")).toBe("重新命名");
});

test("t() returns the translation for the active language", () => {
  expect(translate(tables, "zh-CN", "Appearance")).toBe(tables["zh-CN"]!["Appearance"]!);
  expect(translate(tables, "en-US", "Appearance")).toBe("Appearance");
});

test("t() falls back to English for missing keys", () => {
  const partial = {
    "en-US": { hello: "Hello" },
    "xx-YY": {} as Record<string, string>,
  };
  // Missing in xx-YY → English catalog value.
  expect(translate(partial, "xx-YY", "hello")).toBe("Hello");
  // Missing everywhere → the key itself.
  expect(translate(partial, "xx-YY", "unknown.key")).toBe("unknown.key");
  // Unknown language → English catalog.
  expect(translate(partial, "zz-ZZ", "hello")).toBe("Hello");
});

test("t() interpolates {name} and {{name}} placeholders", () => {
  const partial = { "en-US": { greeting: "Hello {name}", formal: "Hi {{name}}" } };
  expect(translate(partial, "en-US", "greeting", { name: "Ada" })).toBe("Hello Ada");
  expect(translate(partial, "en-US", "formal", { name: "Ada" })).toBe("Hi Ada");
  expect(translate(partial, "en-US", "greeting")).toBe("Hello {name}");
});

test("availableLanguages lists bundled locales with native names", () => {
  expect(availableLanguages()).toContain("en-US");
  expect(availableLanguages()).toContain("zh-CN");
  expect(languageNativeName("en-US")).toBe("English");
  expect(languageNativeName("zh-CN")).toBe("简体中文");
  expect(languageNativeName("xx-YY")).toBe("xx-YY");
});

test("detectLanguage matches the system language exactly, then by primary tag", () => {
  const known = ["en-US", "zh-CN", "ru-RU"];
  expect(detectLanguage(["zh-CN", "en"], known)).toBe("zh-CN");
  expect(detectLanguage(["zh-Hans-CN", "en-GB"], known)).toBe("zh-CN");
  const withTaiwan = [...known, "zh-TW"];
  expect(detectLanguage(["zh-TW", "zh", "en"], withTaiwan)).toBe("zh-TW");
  expect(detectLanguage(["zh-Hant-TW"], withTaiwan)).toBe("zh-TW");
  expect(detectLanguage(["zh-HK", "en"], withTaiwan)).toBe("zh-TW");
  expect(detectLanguage(["zh", "en"], withTaiwan)).toBe("zh-CN");
  expect(detectLanguage(["zh-Hant-TW"], known)).toBe("zh-CN");
  expect(detectLanguage(["ru"], known)).toBe("ru-RU");
  expect(detectLanguage(["en-GB", "zh"], known)).toBe("en-US");
  expect(detectLanguage(["fr-FR", "de"], known)).toBeNull();
  expect(detectLanguage([], known)).toBeNull();
});
