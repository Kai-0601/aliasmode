import { useState, type ReactNode } from "react";
import type { UiProfile } from "./api.ts";
import { useTranslation } from "./i18n.tsx";

/** Values as typed in the dialog. A field that is absent stays as it is on every profile. */
export interface BulkEdit {
  name?: { prefix: string; start: string };
  platform?: string;
  tags?: { mode: "add" | "remove" | "replace"; text: string };
  notes?: { mode: "replace" | "append"; text: string };
  timezone?: string;
  locale?: string;
  resolution?: string;
  platformOs?: string;
  cores?: string;
  blockMedia?: boolean;
}

export type BulkField = keyof BulkEdit;

/** Values that change the browser fingerprint. A mobile persona keeps its own. */
const FINGERPRINT_FIELDS = ["timezone", "locale", "resolution", "platformOs", "cores"] as const satisfies readonly BulkField[];

export function parseTags(text: string): string[] {
  const seen = new Map<string, string>();
  for (const tag of text.split(/[,，、\n]/).map((item) => item.trim()).filter(Boolean)) {
    if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
  }
  return [...seen.values()];
}

/** The profile-editor fields to save on one profile. `index` is its place in the list, for the number in the name. */
export function bulkEditFields(
  edit: BulkEdit, profile: { engine: "chromium" | "firefox"; mobilePersona?: boolean; tags: string[]; notes?: string }, index: number,
): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  if (edit.name) set.name = `${edit.name.prefix}${String(Number(edit.name.start) + index).padStart(edit.name.start.trim().length, "0")}`;
  if (edit.platform !== undefined) set.platform = edit.platform.trim();
  if (edit.tags) {
    const typed = parseTags(edit.tags.text);
    const low = new Set(typed.map((tag) => tag.toLowerCase()));
    const others = profile.tags.filter((tag) => !low.has(tag.toLowerCase()));
    set.tags = edit.tags.mode === "replace" ? typed
      : edit.tags.mode === "remove" ? others
        : [...profile.tags, ...typed.filter((tag) => !profile.tags.some((own) => own.toLowerCase() === tag.toLowerCase()))];
  }
  if (edit.notes) set.notes = edit.notes.mode === "append" ? [profile.notes?.trim(), edit.notes.text.trim()].filter(Boolean).join("\n") : edit.notes.text.trim();
  if (edit.blockMedia !== undefined) set.blockMedia = edit.blockMedia;
  if (!profile.mobilePersona) {
    for (const field of FINGERPRINT_FIELDS) {
      if (edit[field] !== undefined && !(field === "platformOs" && profile.engine === "firefox")) set[field] = edit[field]!.trim();
    }
  }
  return set;
}

const passes = (check: () => unknown): boolean => { try { check(); return true; } catch { return false; } };

/** The fields with a value the server would refuse, so one typing error does not fail on every profile. */
export function bulkEditErrors(edit: BulkEdit): BulkField[] {
  const { name, tags, notes, timezone, locale, resolution, cores } = edit;
  const bad: BulkField[] = [];
  if (name && !/^\d{1,9}$/.test(name.start.trim())) bad.push("name");
  if (tags && tags.mode !== "replace" && !parseTags(tags.text).length) bad.push("tags");
  if (notes?.mode === "append" && !notes.text.trim()) bad.push("notes");
  if (timezone?.trim() && !passes(() => new Intl.DateTimeFormat("en", { timeZone: timezone.trim() }))) bad.push("timezone");
  if (locale?.trim() && !passes(() => Intl.getCanonicalLocales(locale.trim()))) bad.push("locale");
  if (resolution !== undefined && !/^\d{3,5}\s*[*x×]\s*\d{3,5}$/i.test(resolution.trim())) bad.push("resolution");
  if (cores?.trim() && !(Number.isInteger(Number(cores)) && Number(cores) >= 1 && Number(cores) <= 256)) bad.push("cores");
  return bad;
}

const INITIAL: Required<BulkEdit> = {
  name: { prefix: "", start: "1" }, platform: "", tags: { mode: "add", text: "" }, notes: { mode: "append", text: "" }, blockMedia: true,
  timezone: "", locale: "", resolution: "", platformOs: "", cores: "",
};

/** `profiles` are in list order. `onSave` closes the dialog and reports the result on the list. */
export function BulkEditDialog({ profiles, fingerprint, platformPicker, onClose, onSave, onProxies }: {
  profiles: UiProfile[];
  /** False on a server that takes no fingerprint edits. */
  fingerprint: boolean;
  platformPicker: (value: string, onChange: (value: string) => void) => ReactNode;
  onClose: () => void;
  onSave: (edit: BulkEdit) => void;
  onProxies?: () => void;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState(INITIAL);
  const [on, setOn] = useState<ReadonlySet<BulkField>>(new Set());
  const [tried, setTried] = useState(false);
  const put = <K extends BulkField>(field: K, value: Required<BulkEdit>[K]) => setValues((current) => ({ ...current, [field]: value }));
  const edit = Object.fromEntries([...on].map((field) => [field, values[field]])) as BulkEdit;
  const errors = new Set(bulkEditErrors(edit));
  const mobile = profiles.filter((profile) => profile.mobilePersona).length;
  const firefox = profiles.filter((profile) => profile.engine === "firefox").length;
  const touchesFingerprint = FINGERPRINT_FIELDS.some((field) => on.has(field));
  const save = () => { setTried(true); if (on.size && !errors.size) onSave(edit); };

  const row = (field: BulkField, label: string, control: ReactNode, problem = "") => <div className={`bulk-row${on.has(field) ? " on" : ""}`}>
    <label className="extchk">
      <input type="checkbox" checked={on.has(field)} onChange={(event) => {
        const next = new Set(on);
        if (event.target.checked) next.add(field); else next.delete(field);
        setOn(next);
      }} />
      <span>{label}</span>
    </label>
    {on.has(field) && <div className="bulk-control fld">
      {control}
      {tried && errors.has(field) && <div className="modal-err" role="alert">{problem}</div>}
    </div>}
  </div>;
  const text = (field: "timezone" | "locale" | "resolution" | "cores", label: string, placeholder: string) =>
    <input aria-label={label} value={values[field]} placeholder={placeholder} onChange={(event) => put(field, event.target.value)} />;
  const first = bulkEditFields({ name: values.name }, { engine: "chromium", tags: [] }, 0).name as string;
  const last = bulkEditFields({ name: values.name }, { engine: "chromium", tags: [] }, profiles.length - 1).name as string;

  return <div className="modal-backdrop" onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
    <form className="modal bulk-edit" role="dialog" aria-modal="true" aria-labelledby="bulk-edit-title" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <div className="modal-head" id="bulk-edit-title">{t("Edit {count} profiles", { count: profiles.length.toLocaleString() })}</div>
      <div className="modal-body">
        <p className="hint">{t("Tick what you want to change. Everything else stays as it is on each profile.")}</p>
        <div className="bulk-rows">
          {row("name", t("Name"), <>
            <div className="fld-row">
              <label className="fld grow"><span>{t("Text before the number")}</span>
                <input autoFocus value={values.name.prefix} placeholder="shop-" onChange={(event) => put("name", { ...values.name, prefix: event.target.value })} /></label>
              <label className="fld no"><span>{t("First number")}</span>
                <input inputMode="numeric" value={values.name.start} onChange={(event) => put("name", { ...values.name, start: event.target.value })} /></label>
            </div>
            {!errors.has("name") && <small>{t("In list order: {first} to {last}", { first, last })}</small>}
          </>, t("Enter a whole number."))}
          {row("platform", t("Platform"), platformPicker(values.platform, (value) => put("platform", value)))}
          {row("tags", t("Tags"), <>
            <select aria-label={t("What to do with the tags")} value={values.tags.mode} onChange={(event) => put("tags", { ...values.tags, mode: event.target.value as "add" })}>
              <option value="add">{t("Add these tags")}</option><option value="remove">{t("Remove these tags")}</option><option value="replace">{t("Replace all tags")}</option>
            </select>
            <input aria-label={t("Tags")} value={values.tags.text} placeholder="warmup, us, priority" onChange={(event) => put("tags", { ...values.tags, text: event.target.value })} />
            {values.tags.mode === "replace" && !values.tags.text.trim() && <small>{t("Leave it blank to remove every tag.")}</small>}
          </>, t("Enter at least one tag."))}
          {row("notes", t("Notes"), <>
            <select aria-label={t("What to do with the notes")} value={values.notes.mode} onChange={(event) => put("notes", { ...values.notes, mode: event.target.value as "append" })}>
              <option value="append">{t("Add below the current notes")}</option><option value="replace">{t("Replace the notes")}</option>
            </select>
            <textarea className="notes" aria-label={t("Notes")} rows={2} value={values.notes.text} onChange={(event) => put("notes", { ...values.notes, text: event.target.value })} />
            {values.notes.mode === "replace" && !values.notes.text.trim() && <small>{t("Leave it blank to remove the notes.")}</small>}
          </>, t("Enter the text to add."))}
          {fingerprint && <>
            {row("blockMedia", t("Save proxy traffic: block images"),
              <select aria-label={t("Save proxy traffic: block images")} value={values.blockMedia ? "1" : ""} onChange={(event) => put("blockMedia", !!event.target.value)}>
                <option value="1">{t("On")}</option><option value="">{t("Off")}</option>
              </select>)}
            {row("timezone", t("Timezone"), <>
              {text("timezone", t("Timezone"), "Europe/Paris")}<small>{t("Leave it blank to follow the proxy.")}</small>
            </>, t("Enter a timezone such as Europe/Paris."))}
            {row("locale", t("Language"), <>
              {text("locale", t("Language"), "en-US")}<small>{t("Leave it blank for automatic.")}</small>
            </>, t("Enter a language code such as en-US."))}
            {row("resolution", t("Screen"), text("resolution", t("Screen"), "1920x1080"), t("Enter a size such as 1920x1080."))}
            {row("platformOs", t("Operating system"), <>
              <select aria-label={t("Operating system")} value={values.platformOs} onChange={(event) => put("platformOs", event.target.value)}>
                <option value="">{t("Automatic — match this computer")}</option>
                <option value="windows">Windows</option><option value="macos">macOS</option><option value="linux">Linux</option>
              </select>
              {firefox > 0 && <small>{t("{count} Firefox profiles keep their operating system.", { count: firefox.toLocaleString() })}</small>}
            </>)}
            {row("cores", t("CPU"), <>
              {text("cores", t("CPU"), "8")}<small>{t("Leave it blank for automatic.")}</small>
            </>, t("Enter a whole number from 1 to 256."))}
          </>}
        </div>
        {touchesFingerprint && <p className="hint">{t("Changing fingerprint settings can make a profile easier to detect or trigger account verification. Open browsers use the new settings after they restart.")}
          {mobile > 0 && <> {t("{count} mobile profiles keep their fingerprint settings.", { count: mobile.toLocaleString() })}</>}</p>}
        {onProxies && <button type="button" className="btn ghost bulk-proxies" onClick={onProxies}>{t("Give these profiles proxies…")}</button>}
      </div>
      <div className="modal-foot">
        <button type="button" className="btn ghost" onClick={onClose}>{t("Cancel")}</button>
        <button type="submit" className="btn primary" disabled={!on.size}>{t("Save to {count} profiles", { count: profiles.length.toLocaleString() })}</button>
      </div>
    </form>
  </div>;
}
