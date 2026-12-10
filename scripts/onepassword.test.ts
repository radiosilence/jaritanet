import { describe, expect, it } from "vitest";
import { fieldValue, withFields, type Item } from "./onepassword.ts";

/** As `op item get --format json` prints one: sections carry generated ids. */
const item: Item = {
  id: "abc",
  title: "pulumi",
  category: "SECURE_NOTE",
  vault: { id: "v" },
  sections: [{ id: "Section_x1", label: "env" }],
  fields: [
    {
      id: "notesPlain",
      type: "STRING",
      purpose: "NOTES",
      label: "notesPlain",
      value: "",
    },
    {
      id: "f1",
      type: "CONCEALED",
      label: "HCLOUD_TOKEN",
      value: "old",
      section: { id: "Section_x1", label: "env" },
    },
  ],
};

describe("fieldValue", () => {
  it("finds a field by its section's label, not its id", () => {
    expect(fieldValue(item, "env", "HCLOUD_TOKEN")).toBe("old");
    expect(fieldValue(item, "Section_x1", "HCLOUD_TOKEN")).toBeUndefined();
  });

  it("treats a field outside the section, or an empty one, as absent", () => {
    expect(fieldValue(item, "secrets", "HCLOUD_TOKEN")).toBeUndefined();
    const empty = withFields(item, { env: { AWS_ACCESS_KEY_ID: "" } });
    expect(fieldValue(empty, "env", "AWS_ACCESS_KEY_ID")).toBeUndefined();
  });
});

describe("withFields", () => {
  it("updates a field in place, keeping its id and everything else", () => {
    const next = withFields(item, { env: { HCLOUD_TOKEN: "new" } });
    expect(next.fields).toHaveLength(2);
    expect(next.fields[1]).toMatchObject({ id: "f1", value: "new" });
    expect(next).toMatchObject({ id: "abc", vault: { id: "v" } });
    expect(next.sections).toEqual(item.sections);
  });

  it("adds a field to an existing section by its id", () => {
    const next = withFields(item, { env: { PULUMI_CONFIG_PASSPHRASE: "p" } });
    expect(next.fields.at(-1)).toEqual({
      id: "",
      type: "CONCEALED",
      label: "PULUMI_CONFIG_PASSPHRASE",
      value: "p",
      section: { id: "Section_x1" },
    });
  });

  it("adds a missing section, named after its label", () => {
    const next = withFields(item, {
      secrets: { koanApnsKey: "-----BEGIN-----\nk\n-----END-----" },
    });
    expect(next.sections).toContainEqual({ id: "secrets", label: "secrets" });
    expect(fieldValue(next, "secrets", "koanApnsKey")).toBe(
      "-----BEGIN-----\nk\n-----END-----",
    );
  });

  it("leaves a field of the same label in another section alone", () => {
    const next = withFields(item, { secrets: { HCLOUD_TOKEN: "elsewhere" } });
    expect(fieldValue(next, "env", "HCLOUD_TOKEN")).toBe("old");
    expect(fieldValue(next, "secrets", "HCLOUD_TOKEN")).toBe("elsewhere");
  });

  it("starts an item with no sections", () => {
    const bare: Item = {
      title: "github-actions",
      category: "SECURE_NOTE",
      fields: [],
    };
    const next = withFields(bare, {
      env: { OP_SERVICE_ACCOUNT_TOKEN: "ops_x" },
    });
    expect(next.sections).toEqual([{ id: "env", label: "env" }]);
    expect(fieldValue(next, "env", "OP_SERVICE_ACCOUNT_TOKEN")).toBe("ops_x");
  });
});
