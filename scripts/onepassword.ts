/**
 * The stack's 1Password items, through `op`.
 *
 * Values reach `op` on stdin, inside an item template, and never as arguments,
 * which other processes on the machine can read. Every write is read back and
 * compared, so a value 1Password stores differently from how it was given
 * fails the write rather than a deploy.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { z } from "zod";

export const VAULT = "JARITANET";

const FieldSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  label: z.string().optional(),
  value: z.string().optional(),
  section: z.looseObject({ id: z.string() }).optional(),
});

const ItemSchema = z.looseObject({
  title: z.string(),
  category: z.string(),
  sections: z
    .array(z.looseObject({ id: z.string(), label: z.string().optional() }))
    .optional(),
  fields: z.array(FieldSchema).default([]),
});

export type Item = z.infer<typeof ItemSchema>;

/** Values by section label, then by field label. */
export type Fields = Record<string, Record<string, string>>;

/**
 * Runs `op`, and returns what it printed. `input` reaches it through `cat`,
 * because `op` reads a template from stdin only when stdin is a pipe, and Node
 * gives a child a socket.
 */
export const op = (args: string[], input?: string) =>
  input === undefined
    ? execFileSync("op", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      })
    : execFileSync("sh", ["-c", 'cat | exec op "$@"', "sh", ...args], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "inherit"],
      });

/** The value of field `label` in section `section`; empty counts as absent. */
export const fieldValue = (item: Item, section: string, label: string) => {
  const ids = new Set(
    (item.sections ?? []).filter((s) => s.label === section).map((s) => s.id),
  );
  const field = item.fields.find(
    (f) =>
      f.label === label && f.section !== undefined && ids.has(f.section.id),
  );
  return field?.value || undefined;
};

/**
 * `item` with every value in `fields` set, adding the sections and concealed
 * fields it lacks and leaving everything else as it was. A new field's id is
 * left empty for 1Password to generate.
 */
export const withFields = (item: Item, fields: Fields): Item => {
  const sections = [...(item.sections ?? [])];
  const list = [...item.fields];
  for (const [section, values] of Object.entries(fields)) {
    let id = sections.find((s) => s.label === section)?.id;
    if (id === undefined) {
      id = section;
      sections.push({ id, label: section });
    }
    for (const [label, value] of Object.entries(values)) {
      const index = list.findIndex(
        (f) => f.label === label && f.section?.id === id,
      );
      if (index === -1) {
        list.push({ id: "", type: "CONCEALED", label, value, section: { id } });
      } else {
        list[index] = { ...list[index], value };
      }
    }
  }
  return { ...item, sections, fields: list };
};

/** The item titled `title` in the vault, or undefined when there is none. */
export const readItem = (title: string) => {
  const result = spawnSync(
    "op",
    ["item", "get", title, "--vault", VAULT, "--format", "json"],
    { encoding: "utf8" },
  );
  if (result.status === 0) return ItemSchema.parse(JSON.parse(result.stdout));
  if (/isn't an item/.test(result.stderr)) return undefined;
  throw new Error(`op item get ${title}: ${result.stderr.trim()}`);
};

/**
 * Sets each value in `fields` on the item titled `title`, creating the item,
 * its sections and its fields as needed, then reads it back to check that
 * every value was stored exactly as given.
 */
export const writeFields = (title: string, fields: Fields, note = "") => {
  const current = readItem(title);
  const next = withFields(
    current ?? {
      title,
      category: "SECURE_NOTE",
      fields: [
        {
          id: "notesPlain",
          type: "STRING",
          purpose: "NOTES",
          label: "notesPlain",
          value: note,
        },
      ],
    },
    fields,
  );
  const template = JSON.stringify(next);
  if (current)
    op(["item", "edit", title, "--vault", VAULT, "--format", "json"], template);
  else
    op(["item", "create", "--vault", VAULT, "--format", "json", "-"], template);

  const stored = readItem(title);
  for (const [section, values] of Object.entries(fields)) {
    for (const [label, value] of Object.entries(values)) {
      if (
        stored === undefined ||
        fieldValue(stored, section, label) !== value
      ) {
        throw new Error(
          `1Password did not store ${title}: ${section}.${label} as it was given`,
        );
      }
    }
  }
};
