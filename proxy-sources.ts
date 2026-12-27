/** The user's own proxy providers: a link to buy, and a provider link that returns the bought proxies as text. */

import { randomUUID } from "node:crypto";
import { windowsSystemTool } from "./browser-install.ts";
import { fetchLink, webLink } from "./proxy-marks.ts";
import type { ProfileStore } from "./store.ts";
import type { ProxySourceView } from "./proxy-tools-types.ts";

const ACTIONS = new Set(["source-list", "source-save", "source-delete", "source-open", "source-fetch"]);
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 1024 * 1024;

/** The desktop shell opens only links it knows, so a link of the user is opened from here, with no shell in between. */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [windowsSystemTool("rundll32.exe"), "url.dll,FileProtocolHandler", url];
  return [platform === "darwin" ? "/usr/bin/open" : "xdg-open", url];
}

function openInBrowser(url: string): void {
  Bun.spawn(browserCommand(url), { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
}

async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    size += part.value.byteLength;
    if (size > FETCH_MAX_BYTES) {
      void reader!.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(part.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks)).trim();
}

/** Null when the path is not one of these actions. No answer quotes the import link. */
export async function handleProxySourceRequest(
  req: Request, store: ProfileStore, open: (url: string) => void = openInBrowser, timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response | null> {
  const action = new URL(req.url).pathname.split("/").pop()!;
  if (!ACTIONS.has(action)) return null;
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const refuse = (error: string, status = 400) => reply({ ok: false, error }, status);
  const list = () => reply({ ok: true, sources: store.listProxySources().map(({ importUrl, ...source }): ProxySourceView => ({ ...source, hasImportUrl: !!importUrl })) });
  if (action === "source-list") return list();
  const body = await req.json().catch(() => null) as { id?: unknown; name?: unknown; buyUrl?: unknown; importUrl?: unknown } | null;
  const source = store.listProxySources().find((item) => item.id === body?.id);
  if (!source && (action !== "source-save" || body?.id !== undefined)) return refuse("This proxy source is gone", 404);

  if (action === "source-save") {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 60) return refuse("Enter a name of 60 characters or fewer");
    const link = (value: unknown, saved = "") => value === undefined ? saved : typeof value === "string" ? value.trim() : null;
    const buyUrl = link(body!.buyUrl, source?.buyUrl), importUrl = link(body!.importUrl, source?.importUrl);
    if (buyUrl === null || importUrl === null || [buyUrl, importUrl].some((url) => url && !webLink(url))) return refuse("Enter an http or https link");
    if (!buyUrl && !importUrl) return refuse("Enter a buy link or an import link");
    store.saveProxySource({ id: source?.id ?? randomUUID(), name, buyUrl, importUrl });
    return list();
  }
  if (action === "source-delete") {
    store.deleteProxySource(source!.id);
    return list();
  }
  if (action === "source-open") {
    if (!webLink(source!.buyUrl)) return refuse("This proxy source has no buy link");
    try { open(new URL(source!.buyUrl).href); } catch { return refuse("The browser could not be opened", 500); }
    return reply({ ok: true });
  }
  if (!source!.importUrl) return refuse("This proxy source has no import link");
  try {
    const answer = await fetchLink(source!.importUrl, AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]));
    if (!answer.ok) {
      void answer.body?.cancel().catch(() => {});
      return refuse(`The import link answered with an error (${answer.status})`, 502);
    }
    const input = await readText(answer);
    return input ? reply({ ok: true, input }) : refuse("The import link returned no proxies", 502);
  } catch {
    return refuse("The import link could not be read", 502);
  }
}
