import { expect, test } from "bun:test";
import { HISTORY_WIDTH, clampWidth, parseWidth, widthAfterKey } from "./resize-handle.tsx";

test("a kept width stays inside the limits, and a broken one means the default", () => {
  expect(clampWidth(HISTORY_WIDTH, 5000)).toBe(HISTORY_WIDTH.max);
  expect(clampWidth(HISTORY_WIDTH, 300.4)).toBe(300);
  expect(parseWidth(HISTORY_WIDTH, "10")).toBe(HISTORY_WIDTH.min);
  for (const raw of [null, "", " ", "wide", "NaN"]) expect(parseWidth(HISTORY_WIDTH, raw)).toBeNull();
});

test("the arrow keys move the line the way they point", () => {
  expect(widthAfterKey(HISTORY_WIDTH, 300, "ArrowRight", "ArrowRight")).toBe(316);
  expect(widthAfterKey(HISTORY_WIDTH, 300, "ArrowRight", "ArrowLeft")).toBe(284);
  expect(widthAfterKey(HISTORY_WIDTH, HISTORY_WIDTH.max, "ArrowRight", "ArrowRight")).toBe(HISTORY_WIDTH.max);
  expect(widthAfterKey(HISTORY_WIDTH, 300, "Home", "ArrowRight")).toBe(HISTORY_WIDTH.min);
  expect(widthAfterKey(HISTORY_WIDTH, 300, "Tab", "ArrowRight")).toBeNull();
});
