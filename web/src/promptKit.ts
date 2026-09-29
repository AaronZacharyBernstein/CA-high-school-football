// Pure helpers behind the Prompts tab: fill a prompt's template, gate Copy
// on its required fields, and shape the list behind "Fill last week". Each
// prompt is one file in ./prompts/ (see promptRegistry.ts). No React or DOM
// here, so the root test suite covers them (test/prompts.test.ts).

export interface FieldDef {
  // The form, draft and saved-list key.
  key: string;
  // Names the field for screen readers and in the missing list.
  label: string;
  required?: boolean;
  // A whole number (the week): numeric keypad, digits only.
  numeric?: boolean;
  placeholder?: string;
  // Phone keyboard capitalization: "words" for names, "none" for handles.
  caps?: "words" | "none";
}

export interface FieldGroup {
  title: string;
  hint?: string;
  // Inputs per row from the sm breakpoint up; phones get one per row. Two
  // columns fill top to bottom (1-5, then 6-10), like a ranking.
  columns?: 1 | 2 | 3;
  // Shows each input's position (1, 2, ...) in front of it.
  numbered?: boolean;
  // Text in front of every input of the group, e.g. the camera emoji.
  prefix?: string;
  fields: FieldDef[];
}

// What a template placeholder {NAME} reads: one field, or the filled ones
// of several fields joined (empty ones skipped).
export type Slot = string | { join: string[]; separator: string };

export interface PromptDef {
  // The file's name without .ts; also keys this prompt's browser storage.
  id: string;
  title: string;
  // The reference image, served from web/public.
  image: { src: string; fileName: string; alt: string };
  groups: FieldGroup[];
  slots: Record<string, Slot>;
  // Placeholders are {NAME}, a key of slots. A line with a placeholder whose
  // fields are all optional and all empty is dropped whole, along with one
  // of the blank lines around it, so no double gap is left behind. Such an
  // optional placeholder must be the only one on its line (validatePrompt
  // checks), so a drop never takes a filled value with it.
  template: string;
  // The images to attach, as a checklist beside the actions. The template
  // lists them too, under the same title.
  checklist: { title: string; items: string[] };
  // "Fill last week": the fields a successful Copy saves and a fill loads
  // back, the whole-number field a fill moves on by one, the button's
  // label, and how the saved list is named ("Week {WEEK}").
  carry?: { label: string; keys: string[]; advance?: string; name: string };
}

export type Values = Record<string, string>;

export interface Part {
  text: string;
  // On a placeholder's text: the slot's name, and whether it is unfilled
  // (the text is then the {NAME} placeholder itself).
  slot?: string;
  empty?: boolean;
}

export interface Filled {
  // The prompt as Copy writes it (unfilled required placeholders stay).
  text: string;
  // The same text in pieces, placeholders marked, for the preview.
  parts: Part[];
  // Required fields still empty, in form order.
  missing: FieldDef[];
  complete: boolean;
}

export interface Saved {
  // The carry fields as the copied prompt used them.
  values: Values;
  savedAt: string;
}

const PLACEHOLDER = /\{([^{}\n]+)\}/g;
const WHOLE = /^\d{1,3}$/;

export const fieldsOf = (def: PromptDef): FieldDef[] => def.groups.flatMap((g) => g.fields);

export const blankValues = (def: PromptDef): Values => Object.fromEntries(fieldsOf(def).map((f) => [f.key, ""]));

export const isBlank = (values: Values): boolean => Object.values(values).every((v) => v.trim() === "");

// Where a prompt keeps its draft and its saved list in the browser.
export const storageKey = (def: PromptDef, what: "draft" | "saved") => `hs-slate.prompt.${def.id}.${what}`;

// A field's value as the prompt uses it: trimmed, inner runs of whitespace
// as one space, a whole number without leading zeros. Empty when blank, or
// when a numeric field does not hold a whole number.
export function fieldValue(f: FieldDef, raw: string | undefined): string {
  const v = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!f.numeric) return v;
  return WHOLE.test(v) ? String(Number(v)) : "";
}

const slotKeys = (slot: Slot): string[] => (typeof slot === "string" ? [slot] : slot.join);

// A slot none of whose fields is required: its line drops when it is empty.
function optionalSlot(def: PromptDef): (slot: Slot) => boolean {
  const required = new Set(fieldsOf(def).filter((f) => f.required).map((f) => f.key));
  return (slot) => slotKeys(slot).every((k) => !required.has(k));
}

function reader(def: PromptDef, values: Values): (key: string) => string {
  const byKey = new Map(fieldsOf(def).map((f) => [f.key, f]));
  return (key) => {
    const f = byKey.get(key);
    return f ? fieldValue(f, values[key]) : "";
  };
}

function slotValue(slot: Slot, read: (key: string) => string): string {
  if (typeof slot === "string") return read(slot);
  return slot.join.map(read).filter(Boolean).join(slot.separator);
}

export function missingFields(def: PromptDef, values: Values): FieldDef[] {
  return fieldsOf(def).filter((f) => f.required && fieldValue(f, values[f.key]) === "");
}

// The missing list, with runs of numbered labels folded: "Team 1-10",
// "Team 2, 5-7".
export function missingSummary(fields: FieldDef[]): string[] {
  const out: string[] = [];
  let prefix: string | null = null;
  let runs: [number, number][] = [];
  const flush = () => {
    if (prefix !== null) out.push(prefix + runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", "));
    prefix = null;
    runs = [];
  };
  for (const f of fields) {
    const m = /^(.*\D)(\d+)$/.exec(f.label);
    if (!m) {
      flush();
      out.push(f.label);
      continue;
    }
    const n = Number(m[2]);
    const last = runs[runs.length - 1];
    if (m[1] === prefix && n === last[1] + 1) last[1] = n;
    else if (m[1] === prefix) runs.push([n, n]);
    else {
      flush();
      prefix = m[1];
      runs = [[n, n]];
    }
  }
  flush();
  return out;
}

// Fills the template (see PromptDef.template for the dropped-line rule). A
// placeholder with no slot stays as written; validatePrompt reports it.
export function fillPrompt(def: PromptDef, values: Values): Filled {
  const read = reader(def, values);
  const optional = optionalSlot(def);
  const lines: Part[][] = [];
  const blankLine = (parts: Part[] | undefined) => !!parts && parts.every((p) => p.text.trim() === "");
  let dropped = false;
  for (const line of def.template.split("\n")) {
    if (dropped && line.trim() === "" && (lines.length === 0 || blankLine(lines[lines.length - 1]))) {
      dropped = false;
      continue;
    }
    dropped = false;
    const parts: Part[] = [];
    let drop = false;
    let at = 0;
    for (const m of line.matchAll(PLACEHOLDER)) {
      const name = m[1];
      const slot = def.slots[name];
      if (m.index > at) parts.push({ text: line.slice(at, m.index) });
      at = m.index + m[0].length;
      if (slot === undefined) {
        parts.push({ text: m[0] });
        continue;
      }
      const value = slotValue(slot, read);
      if (value === "" && optional(slot)) drop = true;
      parts.push(value === "" ? { text: m[0], slot: name, empty: true } : { text: value, slot: name });
    }
    if (drop) {
      dropped = true;
      continue;
    }
    if (at < line.length) parts.push({ text: line.slice(at) });
    lines.push(parts);
  }
  // A line dropped at the very end leaves no trailing blank line behind.
  if (dropped && blankLine(lines[lines.length - 1])) lines.pop();
  const parts: Part[] = [];
  lines.forEach((l, i) => {
    if (i > 0) parts.push({ text: "\n" });
    parts.push(...l);
  });
  const missing = missingFields(def, values);
  return { text: parts.map((p) => p.text).join(""), parts, missing, complete: missing.length === 0 };
}

// Fills a one-line text (a label) from the same slots; unfilled
// placeholders stay as written.
export function fillText(def: PromptDef, text: string, values: Values): string {
  const read = reader(def, values);
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const slot = def.slots[name];
    return (slot !== undefined && slotValue(slot, read)) || whole;
  });
}

// What a successful Copy saves for "Fill last week".
export function savedFrom(def: PromptDef, values: Values, savedAt: string): Saved | null {
  if (!def.carry) return null;
  const read = reader(def, values);
  return { values: Object.fromEntries(def.carry.keys.map((k) => [k, read(k)])), savedAt };
}

// The form after "Fill last week": the saved fields, the advance field one
// higher, and every other field (the photo credit) blank.
export function fillFromSaved(def: PromptDef, saved: Saved): Values {
  const out = blankValues(def);
  if (!def.carry) return out;
  for (const k of def.carry.keys) out[k] = saved.values[k] ?? "";
  const adv = def.carry.advance;
  if (adv) out[adv] = WHOLE.test(out[adv]) ? String(Number(out[adv]) + 1) : "";
  return out;
}

const isRecord = (o: unknown): o is Record<string, unknown> => !!o && typeof o === "object" && !Array.isArray(o);

function asObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const o: unknown = JSON.parse(raw);
    return isRecord(o) ? o : null;
  } catch {
    return null;
  }
}

// The saved list from browser storage, or null when there is none or it is
// unreadable (a saved list always has a whole-number advance field).
export function parseSaved(def: PromptDef, raw: string | null): Saved | null {
  const o = asObject(raw);
  if (!def.carry || !o || typeof o.savedAt !== "string" || Number.isNaN(Date.parse(o.savedAt))) return null;
  if (!isRecord(o.values)) return null;
  const stored = o.values;
  const values: Values = {};
  for (const k of def.carry.keys) {
    const v = stored[k];
    values[k] = typeof v === "string" ? v : "";
  }
  const adv = def.carry.advance;
  if (adv && !WHOLE.test(values[adv])) return null;
  return { values, savedAt: o.savedAt };
}

// The autosaved draft from browser storage: known fields only, strings only.
export function parseDraft(def: PromptDef, raw: string | null): Values | null {
  const o = asObject(raw);
  if (!o) return null;
  const out = blankValues(def);
  for (const k of Object.keys(out)) {
    const v = o[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

// Problems with a prompt definition, empty when it is sound. The test suite
// runs this over every file in ./prompts/.
export function validatePrompt(def: PromptDef): string[] {
  const errors: string[] = [];
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(def.id)) errors.push(`id "${def.id}" is not a lowercase slug`);
  const keys = fieldsOf(def).map((f) => f.key);
  for (const k of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) errors.push(`field "${k}" is defined twice`);
  const used = new Set<string>();
  for (const m of def.template.matchAll(PLACEHOLDER)) {
    const slot = def.slots[m[1]];
    if (slot === undefined) errors.push(`template placeholder {${m[1]}} has no slot`);
    else for (const k of slotKeys(slot)) used.add(k);
  }
  for (const [name, slot] of Object.entries(def.slots)) {
    for (const k of slotKeys(slot)) if (!keys.includes(k)) errors.push(`slot {${name}} reads unknown field "${k}"`);
  }
  for (const k of keys) if (!used.has(k)) errors.push(`field "${k}" is not used by the template`);
  const optional = optionalSlot(def);
  for (const line of def.template.split("\n")) {
    const names = [...line.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((n) => def.slots[n] !== undefined);
    if (names.length < 2) continue;
    for (const n of names) {
      if (optional(def.slots[n])) errors.push(`optional placeholder {${n}} shares its line with another placeholder`);
    }
  }
  if (def.carry) {
    for (const k of def.carry.keys) if (!keys.includes(k)) errors.push(`carry names unknown field "${k}"`);
    const adv = def.carry.advance;
    if (adv && !def.carry.keys.includes(adv)) errors.push(`carry.advance "${adv}" is not a carry key`);
    if (adv && !fieldsOf(def).find((f) => f.key === adv)?.numeric) errors.push(`carry.advance "${adv}" is not numeric`);
  }
  const listed = [`${def.checklist.title}:`, ...def.checklist.items.map((item, i) => `${i + 1}. ${item}`)].join("\n");
  if (!def.template.includes(listed)) errors.push("the template does not list the checklist under its title");
  if (!def.image.src.startsWith("/")) errors.push(`image.src "${def.image.src}" is not a site path`);
  return errors;
}
