import { describe, expect, it } from "vitest";
import * as yaml from "yaml";
import { alertingFile, RULES, WORKLOAD } from "./alerts.ts";
import { DATASOURCE_UID } from "./dashboards.ts";

/**
 * Grafana refuses to start on a provisioning file it cannot read, and a rule
 * that asks the wrong question is silent, so these cover what is easy to break
 * in an edit. Neither replaces a look at the rules in Grafana.
 */
describe("alertingFile", () => {
  const file = yaml.parse(alertingFile());
  const rules = file.groups[0].rules;

  /** It expands variables in a contact point, where `$$` is a plain `$`. */
  it("leaves Grafana only the bot's token and chat to expand", () => {
    const settings = yaml.stringify(file.contactPoints).replaceAll("$$", "");
    const names = [...settings.matchAll(/\$\{?(\w+)/g)].map(([, name]) => name);
    expect(names).toEqual(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);
  });

  /** It does not in a rule, where `$$` would stay as it is and match nothing. */
  it("escapes nothing in a rule", () => {
    expect(JSON.stringify(rules)).not.toContain("$$");
  });

  it("asks the provisioned store, and compares what it answers", () => {
    expect(rules).toHaveLength(RULES.length);
    for (const rule of rules) {
      const [query, threshold] = rule.data;
      expect(query.datasourceUid, rule.title).toBe(DATASOURCE_UID);
      expect(threshold.model.expression, rule.title).toBe(query.refId);
      expect(rule.condition, rule.title).toBe(threshold.refId);
    }
  });

  it("gives every rule its own uid", () => {
    expect(new Set(RULES.map((rule) => rule.uid)).size).toBe(RULES.length);
  });
});

/** Anchored, as `label_replace` does. */
const workload = (pod: string) => new RegExp(`^${WORKLOAD}$`).exec(pod)?.[1];

describe("WORKLOAD", () => {
  it.each([
    ["koan-5955d4778d-nl64n", "koan"],
    ["koan-demo-8565469b6f-7zrtq", "koan-demo"],
    ["mcp-gateway-68549f4cb-nmjnp", "mcp-gateway"],
    ["blit-deployment-687d4ec9-7d88b68fc8-vltl4", "blit-deployment-687d4ec9"],
    ["metrics-vmagent-2rfs8", "metrics-vmagent"],
    ["kratt-xray-5q2zg", "kratt-xray"],
    ["koan-backup-29975250-4smzv", "koan-backup"],
  ])("takes %s back to %s", (pod, name) => {
    expect(workload(pod)).toBe(name);
  });
});
