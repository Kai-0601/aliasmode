import { useEffect, useState } from "react";
import type { ProxyCheckView, ProxySourceView } from "../proxy-tools-types.ts";
import { useConfirm } from "./confirm.tsx";
import { folderScope, type FolderInfo } from "../folders.ts";
import { useTranslation } from "./i18n.tsx";

interface SourceForm { id?: string; name: string; buyUrl: string; importUrl: string; hasImportUrl: boolean; dropImport: boolean }

async function sourceRequest<T>(action: string, body: unknown = {}): Promise<T | null> {
  try {
    const response = await fetch(`/ui/api/proxies/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return response.ok ? await response.json() as T : null;
  } catch { return null; }
}

/** The user's own proxy shops: one click to the shop, one click to bring the bought proxies in. */
export function ProxySources({ disabled, onProxies }: {
  disabled: boolean;
  /** Opens Add proxies with this text; empty text is for pasting by hand. */
  onProxies: (text: string) => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [sources, setSources] = useState<ProxySourceView[] | null>(null);
  const [form, setForm] = useState<SourceForm | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  useEffect(() => { void sourceRequest<{ sources: ProxySourceView[] }>("source-list").then((body) => setSources(body?.sources ?? null)); }, []);
  // An older server has no proxy sources.
  if (!sources) return null;

  const open = (source?: ProxySourceView) => {
    setFormError("");
    setForm({ id: source?.id, name: source?.name ?? "", buyUrl: source?.buyUrl ?? "", importUrl: "", hasImportUrl: !!source?.hasImportUrl, dropImport: false });
  };
  const save = async (current: SourceForm) => {
    setBusy("save"); setFormError("");
    const importUrl = current.importUrl.trim() || (current.hasImportUrl && !current.dropImport ? undefined : "");
    const body = await sourceRequest<{ sources: ProxySourceView[] }>("source-save", { id: current.id, name: current.name, buyUrl: current.buyUrl, importUrl });
    setBusy("");
    if (!body) { setFormError(t("The source could not be saved. Enter a name and at least one link that starts with http or https.")); return; }
    setSources(body.sources); setForm(null);
  };
  const remove = async (source: ProxySourceView) => {
    if (!await confirm({ title: t("Delete source"), message: t("Delete “{name}”? Proxies you already saved stay.", { name: source.name }), confirmLabel: t("Delete"), danger: true })) return;
    const body = await sourceRequest<{ sources: ProxySourceView[] }>("source-delete", { id: source.id });
    if (body) setSources(body.sources); else setError(t("The source could not be deleted. Try again."));
  };
  const buy = async (source: ProxySourceView) => {
    setError("");
    if (!await sourceRequest("source-open", { id: source.id })) setError(t("The shop could not be opened. Check the buy link."));
  };
  const bring = async (source: ProxySourceView) => {
    setError("");
    if (!source.hasImportUrl) { onProxies(""); return; }
    setBusy(source.id);
    const body = await sourceRequest<{ input: string }>("source-fetch", { id: source.id });
    setBusy("");
    if (body) onProxies(body.input); else setError(t("“{name}” returned no proxies. Check the import link and your connection.", { name: source.name }));
  };

  return <section className="tools-panel proxy-sources" aria-label={t("My proxy sources")}>
    <div className="proxy-sources-head">
      <strong>{t("My proxy sources")}</strong>
      {!sources.length && <span className="tools-hint">{t("Save the shops you buy from, then buy and import with one click.")}</span>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => open()}>{t("Add source")}</button>
    </div>
    {error && <div className="tools-alert" role="alert">{error}</div>}
    {sources.length > 0 && <ul>{sources.map((source) => <li key={source.id}>
      <span className="proxy-source-name" title={source.name}>{source.name}</span>
      {source.buyUrl && <button type="button" className="btn primary sm" title={source.buyUrl} onClick={() => void buy(source)}>{t("Buy")}</button>}
      <button type="button" className="btn sm" disabled={disabled || !!busy} onClick={() => void bring(source)}>
        {busy === source.id ? t("Importing…") : source.hasImportUrl ? t("Import") : t("Paste proxies")}</button>
      <button type="button" className="btn ghost sm" aria-label={t("Edit {name}", { name: source.name })} onClick={() => open(source)}>{t("Edit")}</button>
      <button type="button" className="btn ghost sm" aria-label={t("Delete {name}", { name: source.name })} onClick={() => void remove(source)}>{t("Delete")}</button>
    </li>)}</ul>}

    {form && <div className="modal-backdrop" onKeyDown={(event) => { if (event.key === "Escape") setForm(null); }}>
      <form className="modal proxy-replace proxy-add" role="dialog" aria-modal="true" aria-labelledby="proxy-source-title" onSubmit={(event) => { event.preventDefault(); void save(form); }}>
        <div className="modal-head"><span id="proxy-source-title">{form.id ? t("Edit source") : t("Add source")}</span></div>
        <div className="modal-body">
          <label className="fld"><span>{t("Name")}</span>
            <input autoFocus maxLength={60} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
          <label className="fld"><span>{t("Buy link")}</span>
            <input value={form.buyUrl} placeholder="https://" autoComplete="off" spellCheck={false} onChange={(event) => setForm({ ...form, buyUrl: event.target.value })} />
            <small>{t("The shop page. It opens in your browser.")}</small></label>
          <label className="fld"><span>{t("Import link")} <span className="muted">{t("(optional)")}</span></span>
            <input type="password" value={form.importUrl} autoComplete="off" spellCheck={false}
              placeholder={form.hasImportUrl && !form.dropImport ? t("Saved. Enter a new link to replace it.") : "https://"}
              onChange={(event) => setForm({ ...form, importUrl: event.target.value })} />
            <small>{t("The download or API link from your provider that returns your proxies as text, one per line. It stays on this computer.")}</small></label>
          {form.hasImportUrl && !form.dropImport && <button type="button" className="btn ghost sm proxy-source-drop" onClick={() => setForm({ ...form, dropImport: true, importUrl: "" })}>{t("Remove link")}</button>}
          {formError && <div className="tools-alert" role="alert">{formError}</div>}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={() => setForm(null)}>{t("Cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy === "save" || !form.name.trim() || !(form.buyUrl.trim() || form.importUrl.trim() || (form.hasImportUrl && !form.dropImport))}>
            {busy === "save" ? t("Saving…") : t("Save")}</button>
        </div>
      </form>
    </div>}
  </section>;
}

/** Who gets the saved proxies: "selected", "missing", or "folder:<name>". */
export function assignTargets(rows: ProxyCheckView[], selectedProfileIds: readonly string[], folders: readonly FolderInfo[], choice: string): string[] {
  const all = rows.flatMap((row) => row.profiles.map((profile) => ({ ...profile, missing: row.status === "missing" })));
  const picked = new Set(selectedProfileIds);
  const scope = choice.startsWith("folder:") ? new Set([choice.slice(7), ...folderScope(folders, choice.slice(7))]) : null;
  return [...new Set(all.filter((profile) => scope ? scope.has(profile.group) : choice === "missing" ? profile.missing : picked.has(profile.id)).map((profile) => profile.id))];
}

/** The best first choice: the profiles selected in the list, then those without a proxy. */
export function firstAssignChoice(rows: ProxyCheckView[], selectedProfileIds: readonly string[], folders: readonly FolderInfo[]): "selected" | "missing" {
  return assignTargets(rows, selectedProfileIds, folders, "selected").length ? "selected" : "missing";
}
