// Pure helpers behind the Prompts tab: fill a prompt's template and gate
// Copy on its required fields. Each prompt is one file in ./prompts/ (see
// promptRegistry.ts). No React or DOM here, so the root test suite covers
// them (test/prompts.test.ts, test/game-preview.test.ts).

export interface FieldDef {
  // The form's key for the field.
  key: string;
  // Names the field for screen readers and in the missing list.
  label: string;
  // The visible label, in a group that shows labels (FieldGroup.labels).
  short?: string;
  required?: boolean;
  // A whole number (the week, a score): numeric keypad, digits only (see
  // numericInput).
  numeric?: boolean;
  // A ranking whose "#" the template already prints: every "#" typed is
  // dropped ("#2" reads 2), and phones get the numeric keypad.
  rank?: boolean;
  // What the prompt reads when an optional field is left blank (the
  // national ranking's "-"). Such a field never drops its line.
  fallback?: string;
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
  // Shows each field's short label in front of its input.
  labels?: boolean;
  // Text in front of every input of the group, e.g. the camera emoji.
  prefix?: string;
  // A button on this group that trades its values, field by field, with
  // the group titled `with` (Swap teams).
  swap?: { with: string; label: string };
  fields: FieldDef[];
}

// What a template placeholder {NAME} reads: one field, or the filled ones
// of several fields joined (empty ones skipped).
export type Slot = string | { join: string[]; separator: string };

export interface CheckItem {
  label: string;
  // Shown after the label, which then turns bold.
  detail?: string;
}

export interface PromptDef {
  // The file's name without .ts.
  id: string;
  title: string;
  // The Prompts page selector's label, for a title too long to fit there
  // ("Top 10"); the selector shows the title otherwise.
  tab?: string;
  // The reference image, served from web/public.
  image: { src: string; fileName: string; alt: string };
  groups: FieldGroup[];
  slots: Record<string, Slot>;
  // Placeholders are {NAME}, a key of slots. A line with a placeholder whose
  // fields are all optional (without a fallback) and all empty is dropped
  // whole, along with one of the blank lines around it, so no double gap is
  // left behind. Such an optional placeholder must be the only one on its
  // line (validatePrompt checks), so a drop never takes a filled value with
  // it.
  template: string;
  // The images to attach, as a checklist beside the actions. When
  // inTemplate is set, the template lists the same labels, one per line,
  // under "TITLE:" (validatePrompt checks it word for word).
  checklist: { title: string; items: CheckItem[]; inTemplate: boolean };
  // The card offers the board's Select a game picker, which fills the form
  // from a game on the board (web/src/gamePrefill.ts): "game" with its
  // preview values (Game Preview), "final" with its final (Final Score).
  prefill?: "game" | "final";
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

const PLACEHOLDER = /\{([^{}\n]+)\}/g;
const WHOLE = /^\d{1,3}$/;

export const fieldsOf = (def: PromptDef): FieldDef[] => def.groups.flatMap((g) => g.fields);

export const blankValues = (def: PromptDef): Values => Object.fromEntries(fieldsOf(def).map((f) => [f.key, ""]));

export const isBlank = (values: Values): boolean => Object.values(values).every((v) => v.trim() === "");

// A field's value as the prompt uses it: trimmed, inner runs of whitespace
// as one space, a ranking without its "#", a whole number without leading
// zeros. Empty when blank, or when a numeric field does not hold a whole
// number; a blank field with a fallback reads the fallback.
export function fieldValue(f: FieldDef, raw: string | undefined): string {
  let v = raw ?? "";
  if (f.rank) v = v.replace(/#/g, "");
  v = v.replace(/\s+/g, " ").trim();
  if (f.numeric) v = WHOLE.test(v) ? String(Number(v)) : "";
  return v === "" && f.fallback !== undefined ? f.fallback : v;
}

// What a numeric field keeps of an edit: its digits, so a letter or symbol
// typed, or pasted around the number (" 51", "Final: 51"), drops. Text that
// holds two numbers or more ("W 51-14", "5.5") stays as it is, so the field
// shows it as wrong (fieldValue reads it as empty) instead of quietly
// keeping part of its digits.
export function numericInput(raw: string): string {
  return (raw.match(/\d+/g) ?? []).length > 1 ? raw : raw.replace(/\D/g, "");
}

// The values after trading two groups' fields, position by position.
export function swapGroups(def: PromptDef, values: Values, a: string, b: string): Values {
  const ga = def.groups.find((g) => g.title === a);
  const gb = def.groups.find((g) => g.title === b);
  if (!ga || !gb || ga.fields.length !== gb.fields.length) return values;
  const out = { ...values };
  ga.fields.forEach((f, i) => {
    const g = gb.fields[i];
    out[f.key] = values[g.key] ?? "";
    out[g.key] = values[f.key] ?? "";
  });
  return out;
}

const slotKeys = (slot: Slot): string[] => (typeof slot === "string" ? [slot] : slot.join);

// A slot none of whose fields is required or has a fallback: its line drops
// when it is empty.
function optionalSlot(def: PromptDef): (slot: Slot) => boolean {
  const kept = new Set(
    fieldsOf(def)
      .filter((f) => f.required || f.fallback !== undefined)
      .map((f) => f.key),
  );
  return (slot) => slotKeys(slot).every((k) => !kept.has(k));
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

// What Copy prompt writes: the whole filled prompt, first line to last,
// whatever part of it the preview box shows; nothing while a required field
// is empty.
export const copyPayload = (filled: Filled): string | null => (filled.complete ? filled.text : null);

// Browser storage the Prompts tab kept until 2026-10-01 (autosaved drafts
// and the list saved for next week, keyed hs-slate.prompt.<id>.draft and
// .saved). Nothing is stored any more; the app clears these keys on load so
// no stale data lingers on a device. Returns the keys it removed.
export const OLD_STORAGE_PREFIX = "hs-slate.prompt.";

export interface KeyStore {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

export function forgetOldStorage(store: KeyStore): string[] {
  const old: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k !== null && k.startsWith(OLD_STORAGE_PREFIX)) old.push(k);
  }
  for (const k of old) store.removeItem(k);
  return old;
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
  for (const f of fieldsOf(def)) {
    if (f.required && f.fallback !== undefined) errors.push(`field "${f.key}" is required and has a fallback`);
  }
  const titles = def.groups.map((g) => g.title);
  for (const t of new Set(titles.filter((t, i) => titles.indexOf(t) !== i))) errors.push(`group "${t}" is defined twice`);
  for (const g of def.groups) {
    if (!g.swap) continue;
    const other = def.groups.find((o) => o.title === g.swap!.with);
    if (!other || other === g) errors.push(`group "${g.title}" swaps with unknown group "${g.swap.with}"`);
    else if (other.fields.length !== g.fields.length) {
      errors.push(`group "${g.title}" swaps with "${other.title}", which has a different number of fields`);
    }
  }
  const labels = def.checklist.items.map((i) => i.label);
  for (const l of new Set(labels.filter((l, i) => labels.indexOf(l) !== i))) errors.push(`checklist item "${l}" is listed twice`);
  if (def.checklist.inTemplate) {
    const listed = [`${def.checklist.title}:`, ...labels].join("\n");
    if (!def.template.includes(listed)) errors.push("the template does not list the checklist under its title");
  }
  if (!def.image.src.startsWith("/")) errors.push(`image.src "${def.image.src}" is not a site path`);
  return errors;
}
