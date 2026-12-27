import { afterEach, expect, test } from "bun:test";
import { ProfileStore } from "./store.ts";
import { browserCommand, handleProxySourceRequest } from "./proxy-sources.ts";

const stores: ProfileStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup() {
  const store = new ProfileStore(":memory:");
  stores.push(store);
  const opened: string[] = [];
  const request = async (action: string, body: unknown, timeoutMs?: number) => {
    const answer = await handleProxySourceRequest(new Request(`http://localhost/ui/api/proxies/${action}`, { method: "POST", body: JSON.stringify(body) }), store, (url) => { opened.push(url); }, timeoutMs);
    return { status: answer!.status, text: await answer!.text() };
  };
  return { store, opened, request, json: async (action: string, body: unknown = {}) => JSON.parse((await request(action, body)).text) };
}

test("another action is not handled here", async () => {
  const { store } = setup();
  expect(await handleProxySourceRequest(new Request("http://localhost/ui/api/proxies/list", { method: "POST", body: "{}" }), store)).toBeNull();
});

test("a source is saved, edited and deleted, and its import link is never shown", async () => {
  const { store, request, json } = setup();
  for (const body of [{ name: "", buyUrl: "https://a.example" }, { name: "x".repeat(61), buyUrl: "https://a.example" }, { name: "A" },
    { name: "A", buyUrl: "javascript:alert(1)" }, { name: "A", importUrl: "file:///secret-token" }, { name: "A", buyUrl: 5 }]) {
    const refused = await request("source-save", body);
    expect(refused.status).toBe(400);
    expect(refused.text).not.toContain("secret-token");
  }
  const { sources: [source] } = await json("source-save", { name: " Shop ", buyUrl: "https://shop.example/buy", importUrl: "https://shop.example/list?key=secret-token" });
  expect(source).toEqual({ id: source.id, name: "Shop", buyUrl: "https://shop.example/buy", hasImportUrl: true });
  // Without a link in the request the saved one stays.
  expect(JSON.stringify(await json("source-save", { id: source.id, name: "Shop 2" }))).not.toContain("secret-token");
  expect(store.listProxySources()).toEqual([{ id: source.id, name: "Shop 2", buyUrl: "https://shop.example/buy", importUrl: "https://shop.example/list?key=secret-token" }]);
  expect((await json("source-save", { id: source.id, name: "Shop", importUrl: "" })).sources[0].hasImportUrl).toBe(false);
  expect((await request("source-save", { id: "gone", name: "A", buyUrl: "https://a.example" })).status).toBe(404);
  expect(await json("source-delete", { id: source.id })).toEqual({ ok: true, sources: [] });
  expect((await request("source-delete", { id: source.id })).status).toBe(404);
});

test("only a saved link is opened, as one argument and without a shell", async () => {
  const { opened, request, json } = setup();
  const { sources: [source] } = await json("source-save", { name: "Shop", buyUrl: 'https://shop.example/a b?x="1"&y=2' });
  expect((await request("source-open", { id: source.id, buyUrl: "https://evil.example" })).status).toBe(200);
  expect(opened).toEqual(["https://shop.example/a%20b?x=%221%22&y=2"]);
  const { sources: [, second] } = await json("source-save", { name: "Import only", importUrl: "https://shop.example/list" });
  expect((await request("source-open", { id: second.id })).status).toBe(400);
  expect(browserCommand("https://a.example/?b&c", "win32").slice(1)).toEqual(["url.dll,FileProtocolHandler", "https://a.example/?b&c"]);
  expect(browserCommand("https://a.example/", "darwin")).toEqual(["/usr/bin/open", "https://a.example/"]);
  expect(browserCommand("https://a.example/", "linux")).toEqual(["xdg-open", "https://a.example/"]);
});

test("the import link returns its text; an error, a huge answer and a slow one are refused without quoting the link", async () => {
  const { request, json } = setup();
  const provider = Bun.serve({ port: 0, fetch: (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/ok") return new Response(`1.2.3.4:80:${req.headers.get("authorization") ? "auth" : "none"}:p\n`);
    if (path === "/error") return new Response("no", { status: 403 });
    if (path === "/empty") return new Response(" \n");
    let sent = 0;
    // No Content-Length: the size is known only while it is read.
    return new Response(new ReadableStream({ async pull(controller) {
      if (path === "/slow") { if (sent++ === 0) controller.enqueue(new Uint8Array(1)); await Bun.sleep(5000); return; }
      if (sent++ > 40) controller.close(); else controller.enqueue(new Uint8Array(64 * 1024));
    } }));
  } });
  const fetchFrom = async (path: string) => {
    const { sources } = await json("source-save", { name: path, importUrl: `http://user:secret-token@127.0.0.1:${provider.port}${path}` });
    return request("source-fetch", { id: sources.at(-1).id }, 1000);
  };
  try {
    expect(JSON.parse((await fetchFrom("/ok")).text)).toEqual({ ok: true, input: "1.2.3.4:80:auth:p" });
    for (const path of ["/error", "/empty", "/huge", "/slow"]) {
      const refused = await fetchFrom(path);
      expect(refused.status).toBe(502);
      expect(refused.text).not.toContain("secret-token");
      expect(refused.text).not.toContain("127.0.0.1");
    }
  } finally { await provider.stop(true); }
});
