import { expect, test } from "bun:test";
import de from "./locales/de-DE.json";
import es from "./locales/es-ES.json";
import fr from "./locales/fr-FR.json";
import ja from "./locales/ja-JP.json";
import ko from "./locales/ko-KR.json";
import zhTW from "./locales/zh-TW.json";

// This fork adds these five. After an upstream merge, `missing` lists the new texts to translate.
const added: Record<string, Record<string, string>> = { "de-DE": de, "es-ES": es, "fr-FR": fr, "ja-JP": ja, "ko-KR": ko };
const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();

for (const [locale, table] of Object.entries(added)) {
  test(`${locale} has every text of the app, with its placeholders`, () => {
    expect(Object.keys(zhTW).filter((key) => !table[key]?.trim())).toEqual([]);
    expect(Object.keys(table).filter((key) => !(key in zhTW))).toEqual([]);
    expect(Object.entries(table).filter(([key, text]) => !key.startsWith("language.") && placeholders(key) !== placeholders(text))).toEqual([]);
  });
}
