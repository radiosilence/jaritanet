import * as yaml from "yaml";
import { DATASOURCE_UID, REAL_CONTAINER } from "./dashboards.ts";

/**
 * A pod's name without what its controller adds, in RE2: the ReplicaSet's hash
 * or the CronJob's schedule, then the pod's own suffix. Kubernetes writes both
 * hashes in an alphabet without vowels, so the words of a name do not match.
 */
const HASH = "[bcdfghjklmnpqrstvwxz2456789]";
export const WORKLOAD = `(.+?)(-${HASH}{6,10}|-[0-9]{8,})?-${HASH}{5}`;

const POD_MEMORY = `label_replace(sum by (namespace, node, pod) (container_memory_working_set_bytes{${REAL_CONTAINER}}), "workload", "$1", "pod", "${WORKLOAD}")`;

/**
 * What a workload's largest pod stayed under for 95% of a week. The week ended a
 * day ago, or a leak left alone would become what is usual within hours.
 */
const USUAL_MEMORY = `quantile_over_time(0.95, (max by (namespace, workload) (${POD_MEMORY}))[7d:5m] offset 1d)`;

/** Seconds since each kubelet's last sample, which is due every 30. */
const SILENCE = 'min by (node) (lag(up{job="kubelet"}[7d]))';
const SILENT_NODES = `sum(node_collector_zone_size) - count(${SILENCE} <= 45)`;

const TERMINATED = "kubelet_terminated_containers_total";
const FAILED = 'container_type="container",exit_code!="0",reason!="Unknown"';

type Rule = {
  /** Fixed: Grafana knows the rule by it, and a new one is a new rule. */
  uid: string;
  title: string;
  /**
   * Returns a value for everything it watches, healthy or not. The threshold is
   * separate so that no result at all means the metric is gone, and is reported.
   */
  expr: string;
  /** The value past which something is wrong. */
  threshold: { type: "gt" | "lt"; value: number };
  for: string;
  /** Go template over `$labels` and `$values.A`. */
  summary: string;
};

/**
 * What is worth a message. The thresholds were replayed over the metrics from
 * November and December 2026, where normal use stays under them.
 *
 * Grafana keeps a rule that leaves the file, and goes on sending it. One that is
 * removed, or given another uid, has to be named under `deleteRules`.
 */
export const RULES: Rule[] = [
  {
    // Against the workload's own past and not its limit, which is high where a
    // burst is expected. Pods of one workload share a past, so a deploy does not
    // start it again, and a workload has none on its first day. Nothing under
    // 768 MiB counts: a pod whose limit is lower is stopped by that.
    uid: "jaritanet-pod-memory",
    title: "Pod memory far above usual",
    expr: `${POD_MEMORY} / on (namespace, workload) group_left () clamp_min(${USUAL_MEMORY}, 192Mi)`,
    threshold: { type: "gt", value: 4 },
    for: "10m",
    summary:
      '{{ $labels.pod }} on {{ $labels.node }} has used {{ printf "%.1f" $values.A.Value }} times its usual memory for ten minutes.',
  },
  {
    // The node controller counts the nodes that are not Ready and does not name
    // them. So the count is one alert, and each node whose kubelet has gone quiet
    // is another in the same message. That is worth one while the node is Ready
    // too, since the other rules cannot see it. A node deleted from the cluster
    // is not in the controller's total, so removing one sends nothing.
    uid: "jaritanet-node-away",
    title: "Node away",
    expr: `sum(node_collector_unhealthy_nodes_in_zone) or (${SILENCE} > bool 45) * on () group_left () (${SILENT_NODES} > bool 0)`,
    threshold: { type: "gt", value: 0 },
    for: "5m",
    summary:
      "{{ if $labels.node }}{{ $labels.node }} has sent no metrics for five minutes.{{ else }}Nodes not Ready for five minutes: {{ $values.A.Value }}.{{ end }}",
  },
  {
    uid: "jaritanet-node-memory",
    title: "Node low on memory",
    expr: "min by (node) (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)",
    threshold: { type: "lt", value: 0.15 },
    for: "5m",
    summary:
      "{{ $labels.node }} has {{ humanizePercentage $values.A.Value }} of its memory available.",
  },
  {
    // The kubelet's own count, because a container that dies between two scrapes
    // is in no other metric. It names the node and not the pod. `Unknown` is
    // what a reboot leaves behind. A crash loop reaches ten in half an hour, and
    // one that runs a quarter of an hour each time does within three. Reboots and
    // busy days of deploys have reached seven.
    uid: "jaritanet-containers-failing",
    title: "Containers keep failing",
    expr: `sum by (node) (increase(${TERMINATED}{${FAILED}}[3h])) or 0 * sum by (node) (increase(${TERMINATED}[3h]))`,
    threshold: { type: "gt", value: 9 },
    for: "5m",
    summary:
      "Containers on {{ $labels.node }} have failed {{ $values.A.Value }} times in three hours. `kubectl get pods -A -o wide` shows which.",
  },
];

/**
 * One line for each alert, all of one rule. A rule that got no data or no answer
 * from the store has nothing to fill its summary with, for any of its alerts,
 * and says so once. An alert whose series went away did not necessarily recover.
 */
const MESSAGE = `{{ $unchecked := false }}{{ range .Alerts }}{{ $reason := .Annotations.grafana_state_reason }}{{ if eq .Status "resolved" }}{{ if eq $reason "MissingSeries" }}No longer reported{{ else }}Resolved{{ end }}: {{ .Labels.alertname }}{{ with .Labels.pod }}, {{ . }}{{ end }}{{ with .Labels.node }} on {{ . }}{{ end }}
{{ else if match "NoData|Error" $reason }}{{ if not $unchecked }}{{ $unchecked = true }}Cannot check "{{ .Labels.alertname }}": {{ $reason }}
{{ end }}{{ else }}{{ .Annotations.summary }}
{{ end }}{{ end }}{{ .ExternalURL }}`;

/**
 * Grafana's alerting as it provisions it from a file: the rules, the Telegram
 * chat, and a policy that sends everything there. The bot's token and the chat
 * come from the environment, so the file itself holds no secret.
 */
export function alertingFile() {
  return yaml.stringify({
    apiVersion: 1,
    contactPoints: [
      {
        name: "telegram",
        receivers: [
          {
            uid: "jaritanet-telegram",
            type: "telegram",
            settings: {
              bottoken: "$TELEGRAM_BOT_TOKEN",
              chatid: "$TELEGRAM_CHAT_ID",
              // Grafana expands `$NAME` in a contact point, and nowhere in a rule.
              message: MESSAGE.replaceAll("$", "$$$$"),
              parse_mode: "None",
              disable_web_page_preview: true,
            },
          },
        ],
      },
    ],
    policies: [
      {
        receiver: "telegram",
        group_by: ["alertname"],
        group_wait: "30s",
        group_interval: "5m",
        repeat_interval: "12h",
      },
    ],
    groups: [
      {
        name: "jaritanet",
        folder: "jaritanet",
        interval: "1m",
        rules: RULES.map((rule) => ({
          uid: rule.uid,
          title: rule.title,
          condition: "B",
          for: rule.for,
          // `Alerting` waits out `for`, which a restart of the store does not
          // reach, and keeps the rule's own name on the alert.
          noDataState: "Alerting",
          execErrState: "Alerting",
          annotations: { summary: rule.summary },
          data: [
            {
              refId: "A",
              datasourceUid: DATASOURCE_UID,
              relativeTimeRange: { from: 600, to: 0 },
              model: { refId: "A", expr: rule.expr, instant: true },
            },
            {
              refId: "B",
              datasourceUid: "__expr__",
              model: {
                refId: "B",
                type: "threshold",
                expression: "A",
                conditions: [
                  {
                    evaluator: {
                      type: rule.threshold.type,
                      params: [rule.threshold.value],
                    },
                  },
                ],
              },
            },
          ],
        })),
      },
    ],
  });
}
