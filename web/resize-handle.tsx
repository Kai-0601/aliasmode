import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "./i18n.tsx";
import { readPref, writePref } from "./shell-prefs.ts";

/** A width the user can drag. It is set as a CSS variable, so the stylesheet can still limit it in a small window. */
export interface WidthSpec {
  pref: string;
  cssVar: string;
  min: number;
  max: number;
  initial: number;
}

export const HISTORY_WIDTH: WidthSpec = { pref: "aliasmode.agent.historyWidth", cssVar: "--agent-history-set", min: 200, max: 480, initial: 264 };
export const COLUMN_WIDTH: WidthSpec = { pref: "aliasmode.agent.columnWidth", cssVar: "--agent-column-set", min: 560, max: 1600, initial: 760 };
export const PANEL_WIDTH: WidthSpec = { pref: "aliasmode.agent.panelWidth", cssVar: "--agent-panel-set", min: 340, max: 900, initial: 420 };

const KEY_STEP = 16;

export function clampWidth(spec: WidthSpec, width: number): number {
  return Math.round(Math.min(spec.max, Math.max(spec.min, width)));
}

/** The kept width, or null for the default. */
export function parseWidth(spec: WidthSpec, raw: string | null): number | null {
  const width = Number(raw);
  return raw?.trim() && Number.isFinite(width) ? clampWidth(spec, width) : null;
}

/** The width after a key press, or null when the key does nothing. `grow` is the arrow key that makes the part wider. */
export function widthAfterKey(spec: WidthSpec, width: number, key: string, grow: "ArrowLeft" | "ArrowRight"): number | null {
  if (key === "Home") return spec.min;
  if (key === "End") return spec.max;
  if (key !== "ArrowLeft" && key !== "ArrowRight") return null;
  return clampWidth(spec, width + (key === grow ? KEY_STEP : -KEY_STEP));
}

export function useWidth(spec: WidthSpec) {
  const [width, setWidth] = useState(() => parseWidth(spec, readPref(spec.pref)));
  return {
    spec, width,
    style: width === null ? {} : { [spec.cssVar]: `${width}px` },
    save: (next: number | null) => { setWidth(next); writePref(spec.pref, next === null ? "" : String(next)); },
  };
}

/**
 * The line between two parts: drag it, use the arrow keys, or double-click for the default width.
 * `host` carries the CSS variable and `part` is the element whose width changes; both are ancestors or inside `host`.
 * `factor` is the change in width for each pixel to the right.
 */
export function ResizeHandle({ size, host, part, factor, label, className = "" }: {
  size: ReturnType<typeof useWidth>;
  host: string;
  part: string;
  factor: 1 | -1 | 2;
  label: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const { spec, width, save } = size;
  const measure = (handle: HTMLElement) => {
    const box = handle.closest<HTMLElement>(host)!;
    const element = box.matches(part) ? box : box.querySelector<HTMLElement>(part);
    return { box, now: element?.offsetWidth || width || spec.initial };
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    const { box, now } = measure(handle);
    const from = event.clientX;
    let next: number | null = null;
    box.dataset.resizing = "";
    // The variable is written directly while dragging: a long chat is not rendered again for every pixel.
    const move = (e: globalThis.PointerEvent) => {
      if (next === null && Math.abs(e.clientX - from) < 2) return;
      next = clampWidth(spec, now + (e.clientX - from) * factor);
      box.style.setProperty(spec.cssVar, `${next}px`);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", end);
      delete box.dataset.resizing;
      if (next !== null) save(next);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", end);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = widthAfterKey(spec, measure(event.currentTarget).now, event.key, factor > 0 ? "ArrowRight" : "ArrowLeft");
    if (next === null) return;
    event.preventDefault();
    save(next);
  };
  return <div className={`resize-handle ${className}`} role="separator" aria-orientation="vertical" tabIndex={0} aria-label={label}
    aria-valuemin={spec.min} aria-valuemax={spec.max} aria-valuenow={width ?? spec.initial}
    title={t("Drag to change the width. Double-click for the default.")}
    onPointerDown={onPointerDown} onKeyDown={onKeyDown} onDoubleClick={() => save(null)} />;
}
