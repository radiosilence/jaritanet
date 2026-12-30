/**
 * The dashboards Grafana is provisioned with.
 *
 * Built here rather than pasted in as exported JSON so the panels stay
 * readable and the queries stay reviewable — an exported dashboard is several
 * thousand lines of editor state around a dozen expressions, and a diff on it
 * says nothing. Anything built in the UI on top of these is Grafana's own state
 * and lives in its volume; these are rebuilt from the ConfigMap on every
 * start, which is what makes them safe to change here.
 */

/** Fixed in the provisioned datasource, so panels can name it. */
export const DATASOURCE_UID = "victoriametrics";

/**
 * What Grafana opens on, in place of its own onboarding page.
 *
 * A triage page rather than a subsystem: the three others each answer "how is
 * this part doing", and none of them answers "is anything wrong". Exported so
 * the env var naming the file and the dashboard that file holds are one string
 * rather than two that agree today.
 */
export const HOME_DASHBOARD = "jaritanet-overview";

type Panel = {
  title: string;
  /** Grafana unit id — `bytes`, `Bps`, `percent`, `percentunit`, `s`, `reqps`. */
  unit?: string;
  description?: string;
  max?: number;
  /**
   * More series than a screen has room to name — one per pod, one per route.
   *
   * The table legend below is worth its space on a panel with two lines on it:
   * current and peak, per node, right there. On a panel with thirty it is a
   * scrolling table taller than the graph it belongs to, and on a phone, where
   * every panel is full width and read one at a time, it is the whole screen.
   * Those get a plain list and a single-series tooltip instead.
   */
  busy?: boolean;
  /** `[expression, legend]`, in query order. */
  targets: [string, string][];
};

/**
 * A single number, coloured by whether it is fine.
 *
 * The answer to "is anything fucked" is a colour, not a graph — a graph is what
 * you read once the colour says to. Each of these is a worst-of across the
 * estate, so one glance covers every disk or every container rather than
 * needing the right series to be picked out of a legend first.
 *
 * `topk(1, …)` rather than `max(…)` deliberately: `max` drops the labels, and
 * the useful half of the answer is *which* disk is full. The identity can flip
 * between scrapes when two are neck and neck, which is correct for a panel
 * whose question is "worst, right now".
 */
type Stat = {
  title: string;
  description?: string;
  unit?: string;
  /** `[expression, legend]` — the legend names what the number belongs to. */
  target: [string, string];
  /** `[amber, red]`: where it stops being fine, and where it is a problem. */
  thresholds: [number, number];
  /** Digits after the point; whole numbers unless a fraction is the answer. */
  decimals?: number;
  /**
   * For a number where *less* is worse — time left on a certificate, not
   * percent of a disk used. The thresholds stay ascending, which is what
   * Grafana requires; only the colours run the other way.
   */
  invert?: boolean;
};

const STAT_HEIGHT = 4;

/**
 * A list rather than a number: one row per series, showing only the fields in
 * `columns`. For answers that are names — which folders are damaged — where a
 * count would say how many and leave the reader to go and find out which.
 */
type Table = {
  title: string;
  description?: string;
  unit?: string;
  /** Rows with the same labels are joined, each query adding its own value. */
  exprs: string[];
  /**
   * Field to heading. A field is a label, or a query's value: `Value` when
   * there is one query, `Value #A`, `Value #B` and so on when there are more.
   */
  columns: Record<string, string>;
  /** The heading to rank by, largest first. */
  sortBy?: string;
  /** Shown in place of an empty table, so empty reads as good news. */
  noValue: string;
};

const TABLE_HEIGHT = 6;

/**
 * A picker at the top of the page. `current` is what the page opens on; a list
 * allows several at once, which a query has to match with `=~`.
 */
type Variable = {
  name: string;
  label: string;
  query: string;
  current: string | string[];
};

/**
 * Two panels per row, eight rows high, in declaration order, under a row of
 * stats and then full-width tables if there are any.
 *
 * `$__rate_interval` rather than a fixed window: Grafana sizes it from the
 * panel's own resolution and the scrape interval, so a zoomed-out panel does
 * not average a spike into nothing and a zoomed-in one still has samples to
 * work with.
 */
function dashboard(
  uid: string,
  title: string,
  panels: Panel[],
  stats: Stat[] = [],
  tables: Table[] = [],
  variables: Variable[] = [],
) {
  const statsHeight = stats.length ? STAT_HEIGHT : 0;
  const top = statsHeight + tables.length * TABLE_HEIGHT;
  return {
    uid,
    title,
    tags: ["jaritanet"],
    timezone: "browser",
    schemaVersion: 41,
    refresh: "1m",
    time: { from: "now-24h", to: "now" },
    templating: {
      list: variables.map((variable) => ({
        type: "query",
        name: variable.name,
        label: variable.label,
        datasource: { type: "prometheus", uid: DATASOURCE_UID },
        query: variable.query,
        // On load, so a disk or a node that has gone is not offered.
        refresh: 1,
        sort: 1,
        multi: Array.isArray(variable.current),
        current: { text: variable.current, value: variable.current },
      })),
    },
    panels: [
      ...stats.map((stat, i) => ({
        type: "stat",
        id: 100 + i,
        title: stat.title,
        ...(stat.description && { description: stat.description }),
        gridPos: {
          h: STAT_HEIGHT,
          w: Math.floor(24 / stats.length),
          x: i * Math.floor(24 / stats.length),
          y: 0,
        },
        datasource: { type: "prometheus", uid: DATASOURCE_UID },
        fieldConfig: {
          defaults: {
            unit: stat.unit ?? "short",
            decimals: stat.decimals ?? 0,
            mappings: [],
            thresholds: {
              mode: "absolute",
              steps: [
                { color: stat.invert ? "red" : "green", value: null },
                { color: "orange", value: stat.thresholds[0] },
                {
                  color: stat.invert ? "green" : "red",
                  value: stat.thresholds[1],
                },
              ],
            },
          },
          overrides: [],
        },
        options: {
          reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false },
          // The whole tile takes the colour, so the page answers from across
          // the room rather than needing a number to be read.
          colorMode: "background",
          graphMode: "area",
          // Names the series beside the number — which disk, which container.
          textMode: "value_and_name",
        },
        targets: [
          { expr: stat.target[0], legendFormat: stat.target[1], refId: "A" },
        ],
      })),
      ...tables.map((table, i) => ({
        type: "table",
        id: 200 + i,
        title: table.title,
        ...(table.description && { description: table.description }),
        gridPos: {
          h: TABLE_HEIGHT,
          w: 24,
          x: 0,
          y: statsHeight + i * TABLE_HEIGHT,
        },
        datasource: { type: "prometheus", uid: DATASOURCE_UID },
        fieldConfig: {
          defaults: {
            noValue: table.noValue,
            ...(table.unit && { unit: table.unit }),
          },
          overrides: [],
        },
        options: {
          showHeader: true,
          ...(table.sortBy && {
            sortBy: [{ displayName: table.sortBy, desc: true }],
          }),
        },
        targets: table.exprs.map((expr, n) => ({
          expr,
          instant: true,
          format: "table",
          refId: String.fromCharCode(65 + n),
        })),
        transformations: [
          {
            id: "filterFieldsByName",
            options: { include: { names: Object.keys(table.columns) } },
          },
          { id: "merge", options: {} },
          { id: "organize", options: { renameByName: table.columns } },
        ],
      })),
      ...panels.map((panel, i) => ({
        type: "timeseries",
        id: i + 1,
        title: panel.title,
        ...(panel.description && { description: panel.description }),
        gridPos: {
          h: 8,
          w: 12,
          x: (i % 2) * 12,
          y: top + Math.floor(i / 2) * 8,
        },
        datasource: { type: "prometheus", uid: DATASOURCE_UID },
        fieldConfig: {
          defaults: {
            unit: panel.unit ?? "short",
            min: 0,
            ...(panel.max !== undefined && { max: panel.max }),
            custom: { fillOpacity: 10, showPoints: "never" },
          },
          overrides: [],
        },
        options: {
          legend: panel.busy
            ? { displayMode: "list", placement: "bottom" }
            : {
                displayMode: "table",
                placement: "bottom",
                calcs: ["lastNotNull", "max"],
              },
          tooltip: panel.busy
            ? { mode: "single" }
            : { mode: "multi", sort: "desc" },
        },
        targets: panel.targets.map(([expr, legendFormat], n) => ({
          expr,
          legendFormat,
          refId: String.fromCharCode(65 + n),
        })),
      })),
    ],
  };
}

/**
 * The kernel names a disk by enumeration order, so `sdb` is whichever external
 * was plugged in second this boot. Panels keyed on a mountpoint survive a
 * replug; panels keyed on a device do not, and say so.
 */
const DEVICE_LABEL_CAVEAT =
  "Keyed on the kernel device name, which is assigned by enumeration order — " +
  "replug the externals in a different order and a series follows the name, not the disk.";

/**
 * How full a filesystem is, as a percentage.
 *
 * Shared between the overview's stat and the Disks graph, because the number
 * on the landing page and the number you click through to had better be the
 * same one.
 */
const USED_PERCENT = () =>
  `100 - (node_filesystem_avail_bytes{${REAL_FS}} / node_filesystem_size_bytes{${REAL_FS}} * 100)`;

/**
 * A container's memory as a share of the ceiling it is allowed.
 *
 * `> 0` on the denominator is load-bearing rather than defensive: a container
 * with no limit reports one of zero, and dividing by it yields +Inf, which
 * sorts above every real value and would make it the permanent answer to
 * "what is closest to being killed".
 *
 * `container!=""` is the other half. cAdvisor reports each container *and* the
 * pod-level cgroup that holds them, under the same `pod` label — so every pod
 * appears twice, and anything summed by pod counts it twice. Measured here: 55
 * series where there are 30 containers.
 */
export const REAL_CONTAINER = 'pod!="",container!=""';

const MEMORY_HEADROOM = `container_memory_working_set_bytes{${REAL_CONTAINER}} / (container_spec_memory_limit_bytes{${REAL_CONTAINER}} > 0)`;

/** Real filesystems. tmpfs and the container overlays are noise here. */
const REAL_FS = 'fstype!~"tmpfs|ramfs|squashfs|overlay|fuse.*"';

const disks = dashboard("jaritanet-disks", "Disks", [
  {
    title: "Filesystem used",
    unit: "percent",
    max: 100,
    description:
      "Keyed on mountpoint, which is stable across a replug. This is the one to alert on.",
    targets: [
      [
        `100 - (node_filesystem_avail_bytes{${REAL_FS}} / node_filesystem_size_bytes{${REAL_FS}} * 100)`,
        "{{node}} {{mountpoint}}",
      ],
    ],
  },
  {
    title: "Filesystem free",
    unit: "bytes",
    targets: [
      [`node_filesystem_avail_bytes{${REAL_FS}}`, "{{node}} {{mountpoint}}"],
    ],
  },
  {
    title: "Read throughput",
    unit: "Bps",
    description: DEVICE_LABEL_CAVEAT,
    targets: [
      [
        "rate(node_disk_read_bytes_total[$__rate_interval])",
        "{{node}} {{device}}",
      ],
    ],
  },
  {
    title: "Write throughput",
    unit: "Bps",
    description: DEVICE_LABEL_CAVEAT,
    targets: [
      [
        "rate(node_disk_written_bytes_total[$__rate_interval])",
        "{{node}} {{device}}",
      ],
    ],
  },
  {
    title: "Utilisation",
    unit: "percentunit",
    description: `Share of wall-clock time the device spent servicing IO. ${DEVICE_LABEL_CAVEAT}`,
    targets: [
      [
        "rate(node_disk_io_time_seconds_total[$__rate_interval])",
        "{{node}} {{device}}",
      ],
    ],
  },
  {
    title: "Queue depth",
    description: `Average number of requests in flight — where a mechanical disk being the bottleneck shows up. ${DEVICE_LABEL_CAVEAT}`,
    targets: [
      [
        "rate(node_disk_io_time_weighted_seconds_total[$__rate_interval])",
        "{{node}} {{device}}",
      ],
    ],
  },
]);

/** The disks chosen at the top of the page. cAdvisor names a disk by its path. */
const CHOSEN_DISKS = 'node="$node",device=~"/dev/$disk"';

const appIo = (metric: string) =>
  `container_fs_${metric}{${REAL_CONTAINER},${CHOSEN_DISKS}}`;

/**
 * Everything a disk did, whoever asked. The root cgroup's figures are the
 * disk's own counters, the ones node-exporter reports, but they arrive in the
 * same scrape as the containers', so in bytes the two can be subtracted.
 */
const diskIo = (metric: string) =>
  `container_fs_${metric}{id="/",${CHOSEN_DISKS}}`;

const ratePerApp = (metric: string) =>
  `sum by (container) (rate(${appIo(metric)}[$__rate_interval]))`;

const bytesPerApp = (metric: string) =>
  `sum by (container) (increase(${appIo(metric)}[$__range]))`;

/** Never below zero: the containers are read a few seconds apart. */
const unaccounted = (metric: string) => {
  const total = `sum by (device) (rate(${diskIo(metric)}[30m]))`;
  return `clamp_min(${total} - sum by (device) (rate(${appIo(metric)}[30m])) or ${total}, 0)`;
};

const MERGED_REQUESTS_CAVEAT =
  "An app's operations are counted before the kernel merges adjacent ones, and the disk total after, so a sequential job such as the scrub shows several times more than the disk performed.";

const MIRRORED_WRITES_CAVEAT =
  "RAID1 writes every block to both drives, and written bytes are counted on both. The kernel does not always charge the second copy to the app, so with both drives chosen an app shows between one and two times what it wrote.";

/**
 * Which app is making a node's disks busy. The Disks dashboard says that a disk
 * is busy; this one says who is asking, from cAdvisor's count of each
 * container's IO.
 *
 * It opens on lady's two hard drives, which hold /mnt/kontent and can be heard.
 * An app is a container name, since a pod's name changes with every deploy.
 * Reads the page cache answers never reach a disk and are not here.
 */
const diskIoByApp = dashboard(
  "jaritanet-disk-io",
  "Disk IO by app",
  [
    {
      title: "Read operations by app",
      busy: true,
      unit: "iops",
      description: `On a hard drive these matter more than bytes: each one can be a seek, and seeks are what is heard. ${MERGED_REQUESTS_CAVEAT}`,
      targets: [
        [`sum(rate(${diskIo("reads_total")}[$__rate_interval]))`, "disk total"],
        [ratePerApp("reads_total"), "{{container}}"],
      ],
    },
    {
      title: "Write operations by app",
      busy: true,
      unit: "iops",
      description: `A disk total above the apps is writing charged to none of them, such as the filesystem's own metadata, and it goes on while they are idle. ${MERGED_REQUESTS_CAVEAT}`,
      targets: [
        [
          `sum(rate(${diskIo("writes_total")}[$__rate_interval]))`,
          "disk total",
        ],
        [ratePerApp("writes_total"), "{{container}}"],
      ],
    },
    {
      title: "Read throughput by app",
      busy: true,
      unit: "Bps",
      description: "RAID1 reads one copy, so these bytes are counted once.",
      targets: [[ratePerApp("reads_bytes_total"), "{{container}}"]],
    },
    {
      title: "Write throughput by app",
      busy: true,
      unit: "Bps",
      description: MIRRORED_WRITES_CAVEAT,
      targets: [[ratePerApp("writes_bytes_total"), "{{container}}"]],
    },
    {
      title: "Utilisation",
      unit: "percentunit",
      description: `Share of wall-clock time the device spent servicing IO. ${DEVICE_LABEL_CAVEAT}`,
      targets: [
        [
          'rate(node_disk_io_time_seconds_total{node="$node",device=~"$disk"}[$__rate_interval])',
          "{{device}}",
        ],
      ],
    },
    {
      title: "IO pressure",
      unit: "percentunit",
      description:
        "Share of time tasks were held up by IO: at least one of them, or all of them at once. The kernel counts this for the whole node, so it covers every disk and not only the chosen ones.",
      targets: [
        [
          'rate(node_pressure_io_waiting_seconds_total{node="$node"}[$__rate_interval])',
          "some waiting",
        ],
        [
          'rate(node_pressure_io_stalled_seconds_total{node="$node"}[$__rate_interval])',
          "all stalled",
        ],
      ],
    },
    {
      title: "séanced's reads and its uploads",
      unit: "Bps",
      description:
        "A file is read from disk as it is uploaded, so the two lines run together. Reads above the uploads are other work, mostly importing albums.",
      targets: [
        [
          `sum(rate(container_fs_reads_bytes_total{container="seanced",${CHOSEN_DISKS}}[$__rate_interval]))`,
          "read from disk",
        ],
        [
          'sum(rate(slsk_uploaded_bytes_total{node="$node"}[$__rate_interval]))',
          "uploaded",
        ],
      ],
    },
    {
      title: "Throughput no app accounts for",
      unit: "Bps",
      description: `Each disk's total less every container's share: the filesystem's own metadata, anything run on the host outside the cluster, and second copies of RAID1 writes that were not charged to their app. Averaged over 30 minutes, because the containers are not all read at the same moment. In bytes only, since operations are counted differently for a disk and an app. ${DEVICE_LABEL_CAVEAT}`,
      targets: [
        [unaccounted("writes_bytes_total"), "{{device}} written"],
        [unaccounted("reads_bytes_total"), "{{device}} read"],
      ],
    },
  ],
  [],
  [
    {
      title: "Bytes by app",
      description: `Over the selected time range, on the chosen disks. ${MIRRORED_WRITES_CAVEAT}`,
      unit: "bytes",
      exprs: [
        bytesPerApp("reads_bytes_total"),
        bytesPerApp("writes_bytes_total"),
        `${bytesPerApp("reads_bytes_total")} + ${bytesPerApp("writes_bytes_total")}`,
      ],
      columns: {
        container: "App",
        "Value #A": "Read",
        "Value #B": "Written",
        "Value #C": "Total",
      },
      sortBy: "Total",
      noValue: "No app used these disks",
    },
  ],
  [
    {
      name: "node",
      label: "Node",
      query: "label_values(node_disk_io_time_seconds_total, node)",
      current: "lady",
    },
    {
      name: "disk",
      label: "Disk",
      // Optical drives are the virtual machines' empty ones.
      query:
        'label_values(node_disk_io_time_seconds_total{node="$node",device!~"sr.*"}, device)',
      current: ["sda", "sdb"],
    },
  ],
);

const nodes = dashboard("jaritanet-nodes", "Nodes", [
  {
    title: "CPU busy",
    unit: "percent",
    max: 100,
    targets: [
      [
        '100 - (avg by (node) (rate(node_cpu_seconds_total{mode="idle"}[$__rate_interval])) * 100)',
        "{{node}}",
      ],
    ],
  },
  {
    title: "Memory used",
    unit: "percent",
    max: 100,
    description:
      "Against MemAvailable, so page cache counts as free — which is what it is.",
    targets: [
      [
        "(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100",
        "{{node}}",
      ],
    ],
  },
  {
    title: "Load average",
    targets: [
      ["node_load1", "{{node}} 1m"],
      ["node_load15", "{{node}} 15m"],
    ],
  },
  {
    title: "Network throughput",
    unit: "Bps",
    description:
      "Physical and tunnel interfaces. The per-pod veths are excluded — there is one per container and they say nothing on their own.",
    targets: [
      [
        'rate(node_network_receive_bytes_total{device!~"lo|cilium.*|lxc.*|veth.*"}[$__rate_interval])',
        "{{node}} {{device}} rx",
      ],
      [
        'rate(node_network_transmit_bytes_total{device!~"lo|cilium.*|lxc.*|veth.*"}[$__rate_interval])',
        "{{node}} {{device}} tx",
      ],
    ],
  },
  {
    title: "Container memory",
    busy: true,
    unit: "bytes",
    description:
      "Working set, which is what the OOM killer looks at — so this against a pod's limit is the answer to why it was killed.",
    targets: [
      [
        `sum by (node, pod) (container_memory_working_set_bytes{${REAL_CONTAINER}})`,
        "{{node}} {{pod}}",
      ],
    ],
  },
  {
    title: "Container CPU",
    busy: true,
    description: "Cores. Compare against the pod's limit before raising it.",
    targets: [
      [
        `sum by (node, pod) (rate(container_cpu_usage_seconds_total{${REAL_CONTAINER}}[$__rate_interval]))`,
        "{{node}} {{pod}}",
      ],
    ],
  },
]);

const edge = dashboard("jaritanet-edge", "Ingress and policy", [
  {
    title: "Dropped packets by reason",
    description:
      '`POLICY_DENIED` is a NetworkPolicy actually refusing something. Empty means nothing was dropped, or that Hubble metrics are off — check `up{job="hubble"}`.',
    targets: [
      [
        "sum by (reason) (rate(hubble_drop_total[$__rate_interval]))",
        "{{reason}}",
      ],
    ],
  },
  {
    title: "Flow verdicts",
    targets: [
      [
        "sum by (verdict) (rate(hubble_flows_processed_total[$__rate_interval]))",
        "{{verdict}}",
      ],
    ],
  },
  {
    title: "Requests by route",
    busy: true,
    unit: "reqps",
    targets: [
      [
        "sum by (router) (rate(traefik_router_requests_total[$__rate_interval]))",
        "{{router}}",
      ],
    ],
  },
  {
    title: "Response codes",
    unit: "reqps",
    targets: [
      [
        "sum by (code) (rate(traefik_router_requests_total[$__rate_interval]))",
        "{{code}}",
      ],
    ],
  },
  {
    title: "Route latency (p95)",
    busy: true,
    unit: "s",
    targets: [
      [
        "histogram_quantile(0.95, sum by (le, router) (rate(traefik_router_request_duration_seconds_bucket[$__rate_interval])))",
        "{{router}}",
      ],
    ],
  },
  {
    title: "Scrape targets up",
    busy: true,
    max: 1,
    description:
      "A job at 0 is a collector that is not collecting — the failure that otherwise presents months later as an empty graph.",
    targets: [["min by (job, node) (up)", "{{node}} {{job}}"]],
  },
]);

/**
 * The page you open when something feels wrong, and the only one you should
 * need to open.
 *
 * The other three are per-subsystem: each answers "how is this part doing",
 * and none answers "is anything wrong". This one is picked from where this
 * estate actually breaks, which is a short and well-evidenced list — mechanical
 * disks in USB enclosures, memory ceilings that have already killed things
 * (#166/#168), a residential uplink carrying pod traffic, a certificate that
 * renews itself or silently does not, and NetworkPolicies that were decorative
 * under flannel and have never been verified under Cilium.
 *
 * The stat row is the whole point: six numbers, each the worst case across the
 * estate, each naming what it belongs to. A red tile says which disk, which
 * pod. The graphs below are for after a tile has told you where to look.
 */
const overview = dashboard(
  HOME_DASHBOARD,
  "Overview",
  [
    {
      title: "Filesystem used",
      unit: "percent",
      max: 100,
      description:
        "Keyed on mountpoint, so it survives the externals being replugged in a different order.",
      targets: [[USED_PERCENT(), "{{node}} {{mountpoint}}"]],
    },
    {
      title: "Disk utilisation",
      unit: "percentunit",
      description: `Share of wall-clock time the device spent servicing IO. Sustained near 1 on the media drive is the usual answer to why streaming stutters — a mechanical disk in a USB enclosure runs out of seeks long before it runs out of bandwidth. ${DEVICE_LABEL_CAVEAT}`,
      targets: [
        [
          "rate(node_disk_io_time_seconds_total[$__rate_interval])",
          "{{node}} {{device}}",
        ],
      ],
    },
    {
      title: "Container CPU",
      busy: true,
      description:
        "Cores. Transcoding is CPU-bound, so this is the other half of why a stream stutters — and the gateway has four cores for the whole estate.",
      targets: [
        [
          `sum by (node, pod) (rate(container_cpu_usage_seconds_total{${REAL_CONTAINER}}[$__rate_interval]))`,
          "{{node}} {{pod}}",
        ],
      ],
    },
    {
      title: "Container memory against its limit",
      busy: true,
      unit: "percentunit",
      max: 1,
      description:
        "1 is the OOM killer. Working set is what it looks at, and the limit is what it compares against, so this is the graph that explains a pod that vanished.",
      targets: [[MEMORY_HEADROOM, "{{pod}} {{container}}"]],
    },
    {
      title: "Container restarts",
      busy: true,
      description:
        "A spike is a container that died. Derived from its start time changing — there is no kube-state-metrics here, so this is the restart counter.",
      targets: [
        [
          `sum by (pod) (changes(container_start_time_seconds{${REAL_CONTAINER}}[$__rate_interval]))`,
          "{{pod}}",
        ],
      ],
    },
    {
      title: "Route latency (p95)",
      busy: true,
      unit: "s",
      description:
        "Per published hostname, measured at Traefik. Slow here with idle disks and idle CPU means the hop between the two machines, not the service.",
      targets: [
        [
          "histogram_quantile(0.95, sum by (le, router) (rate(traefik_router_request_duration_seconds_bucket[$__rate_interval])))",
          "{{router}}",
        ],
      ],
    },
    {
      title: "Collectors reporting",
      description:
        "How many scrape targets each machine is answering — seven or so each. The home box dropping to nothing is the mesh going away, which the tiles above cannot show: a machine that stops reporting has no failing target, it has no target at all.",
      targets: [["count by (node) (up == 1)", "{{node}}"]],
    },
  ],
  [
    {
      title: "Fullest disk",
      unit: "percent",
      description: "Worst mountpoint across both machines, right now.",
      target: [`topk(1, ${USED_PERCENT()})`, "{{node}} {{mountpoint}}"],
      thresholds: [80, 90],
    },
    {
      title: "Busiest disk",
      unit: "percentunit",
      description:
        "Worst device. Near 1 means it is saturated on seeks, which is what a stalled stream or a slow scan looks like from here.",
      target: [
        "topk(1, rate(node_disk_io_time_seconds_total[$__rate_interval]))",
        "{{node}} {{device}}",
      ],
      thresholds: [0.8, 0.95],
    },
    {
      title: "Closest to its limit",
      unit: "percentunit",
      description:
        "The container nearest being OOM-killed. Both of the ones that have been killed here got there this way.",
      target: [`topk(1, ${MEMORY_HEADROOM})`, "{{pod}} {{container}}"],
      thresholds: [0.8, 0.95],
    },
    {
      title: "Collectors down",
      description:
        "Scrape targets answering nothing. Anything but zero means part of the estate is unmeasured, so every other tile is quieter than the truth.",
      target: ["count(up == 0) or vector(0)", "targets"],
      thresholds: [1, 2],
    },
    {
      title: "Certificate renews in",
      unit: "s",
      invert: true,
      description:
        "Time left on the nearest certificate. Let's Encrypt renews at 30 days, so this counting down past a week means the DNS-01 challenge is failing and every hostname goes at once. Blank means Traefik has served no certificate yet.",
      target: ["min(traefik_tls_certs_not_after) - time()", "nearest"],
      thresholds: [7 * 24 * 3600, 21 * 24 * 3600],
    },
    {
      title: "Policy drops",
      description:
        "Packets refused by a NetworkPolicy, per second. These were decorative under flannel and are enforced under Cilium, so a rule that is wrong shows up here rather than as a service that is mysteriously broken.",
      target: [
        'sum(rate(hubble_drop_total{reason="POLICY_DENIED"}[$__rate_interval])) or vector(0)',
        "denied",
      ],
      thresholds: [0.1, 1],
    },
    {
      title: "Kernels refused",
      description:
        "Mainline kernel builds the gateway booted on trial and went back from, because Cilium did not come up on them. Anything but zero means the box is on an older kernel than Zabbly has published, without the fixes in the newer one, until a build passes; `journalctl -t kernel-trial` on the box says why.",
      target: ["sum(jaritanet_kernel_trial_failed) or vector(0)", "refused"],
      thresholds: [1, 2],
    },
  ],
);

/**
 * The Soulseek client, whole: whether it is online, what it gives back, what
 * it is fetching, where each album is on its way into the library, and how it
 * sits in the network. Everything comes from its own `/metrics`, scraped from
 * the pod by annotation; the state gauges (`slsk_jobs`, `slsk_downloads`,
 * `slsk_uploads`) are read from its state at scrape time.
 *
 * Each deploy is a new pod, so every series is aggregated over `pod` and
 * `instance`: without it a day's panel draws one line per pod. Counters the
 * engine keeps start at zero with each process, which `increase()` rides
 * over. Counters read from the database (`slsk_job_outcomes_total`,
 * `slsk_lifetime_*`) start a new pod's series at their full value, so they are
 * merged into one series before `increase()`, or a deploy reads as a spike.
 */
const soulseek = dashboard(
  "jaritanet-soulseek",
  "Soulseek",
  [
    {
      title: "Throughput",
      unit: "Bps",
      targets: [
        ["sum(rate(slsk_uploaded_bytes_total[$__rate_interval]))", "upload"],
        [
          "sum(rate(slsk_downloaded_bytes_total[$__rate_interval]))",
          "download",
        ],
      ],
    },
    {
      title: "Given back and taken",
      description:
        "Totals ever, kept in slsk's database, so a deploy does not reset them.",
      unit: "bytes",
      targets: [
        ["max(slsk_lifetime_uploaded_bytes_total)", "uploaded"],
        ["max(slsk_lifetime_downloaded_bytes_total)", "downloaded"],
      ],
    },
    {
      title: "Uploads by state",
      description:
        "Queued is other users waiting for a slot. A queue that only grows means too few slots, or too little upstream bandwidth.",
      targets: [["max by (state) (slsk_uploads)", "{{state}}"]],
    },
    {
      title: "Users served",
      description:
        "Distinct users an upload has finished to in the last day, the last week, and ever.",
      targets: [
        ['max(slsk_served_users{window="24h"})', "last 24h"],
        ['max(slsk_served_users{window="7d"})', "last 7 days"],
        ['max(slsk_served_users{window="all"})', "ever"],
      ],
    },
    {
      title: "Uploads finished and failed",
      targets: [
        ["sum(increase(slsk_uploads_completed_total[1h]))", "finished / h"],
        ["sum(increase(slsk_uploads_failed_total[1h]))", "failed / h"],
      ],
    },
    {
      title: "Downloads by state",
      description:
        "remote_queued is waiting in someone else's queue; starting is offered and waiting for their connection.",
      targets: [["max by (state) (slsk_downloads)", "{{state}}"]],
    },
    {
      title: "Albums by status",
      description:
        "review: the tagger could not choose a release. suspect: the spectrum says lossy or upsampled. Both wait for a person.",
      targets: [["max by (status) (slsk_jobs)", "{{status}}"]],
    },
    {
      title: "Why albums did not land",
      description:
        "Outcomes other than a clean import, by cause. A cause that keeps recurring is a fix to make in séanced; its triage query lists examples and the version that produced them.",
      targets: [
        [
          'sum by (cause) (increase(max without (pod, instance) (slsk_job_outcomes_total{cause!=""})[1h:]))',
          "{{cause}}",
        ],
      ],
    },
    {
      title: "Albums imported",
      targets: [
        [
          'sum(increase(max without (pod, instance) (slsk_job_outcomes_total{outcome="imported"})[1h:])) or vector(0)',
          "imported / h",
        ],
      ],
    },
    {
      title: "Downloads finished and failed",
      targets: [
        [
          "sum(increase(slsk_downloads_completed_total[1h]))",
          "files finished / h",
        ],
        ["sum(increase(slsk_downloads_failed_total[1h]))", "files failed / h"],
      ],
    },
    {
      title: "Searches",
      description:
        "Requests is every search that reached us; answered is those our shares matched. Dropped means a match was shed because too many answers were already in flight.",
      unit: "reqps",
      targets: [
        ["sum(rate(slsk_search_requests_total[$__rate_interval]))", "received"],
        [
          "sum(rate(slsk_search_responses_total[$__rate_interval]))",
          "answered",
        ],
        [
          "sum(rate(slsk_search_responses_dropped_total[$__rate_interval]))",
          "dropped",
        ],
        ["sum(rate(slsk_searches_sent_total[$__rate_interval]))", "ours"],
      ],
    },
    {
      title: "Distributed network",
      description:
        "Forwarded is searches passed down to children. Branch level 0 with a parent of 0 means we are a branch root, fed by the server directly.",
      targets: [
        [
          "sum(rate(slsk_distributed_forwarded_total[$__rate_interval]))",
          "forwarded / s",
        ],
        ["max(slsk_distributed_children)", "children"],
        ["max(slsk_distributed_parent)", "has parent"],
        ["max(slsk_distributed_branch_level)", "branch level"],
      ],
    },
    {
      title: "Shared library",
      targets: [
        ["max(slsk_shared_files)", "files"],
        ["max(slsk_shared_folders)", "folders"],
      ],
    },
    {
      title: "Connections, messages, wishes",
      targets: [
        ["max(slsk_peer_connections)", "peer connections"],
        ["max(slsk_messages_unread)", "unread messages"],
        ["max(slsk_wishes_open)", "open wishes"],
      ],
    },
  ],
  [
    // What the client is for: how much it has given back against how much
    // it has taken, over the dashboard's range. increase() rides over the
    // counters resetting when the pod restarts. Neither total is good or bad
    // on its own, so they stay green; the ratio is what colours.
    {
      title: "Uploaded",
      description: "Bytes sent to other users over the selected time range.",
      unit: "bytes",
      target: [
        "sum(increase(slsk_uploaded_bytes_total[$__range])) or vector(0)",
        "given",
      ],
      thresholds: [Number.MAX_VALUE, Number.MAX_VALUE],
    },
    {
      title: "Downloaded",
      description:
        "Bytes received from other users over the selected time range.",
      unit: "bytes",
      target: [
        "sum(increase(slsk_downloaded_bytes_total[$__range])) or vector(0)",
        "taken",
      ],
      thresholds: [Number.MAX_VALUE, Number.MAX_VALUE],
    },
    {
      title: "Give/take ratio",
      description:
        "Uploaded over downloaded for the selected range. Amber below 0.5, red below 0.1: taking far more than is given back.",
      target: [
        "sum(increase(slsk_uploaded_bytes_total[$__range])) / sum(increase(slsk_downloaded_bytes_total[$__range]))",
        "ratio",
      ],
      thresholds: [0.1, 0.5],
      invert: true,
      decimals: 2,
    },
    {
      title: "Logged in",
      description:
        "Red means the client is not on the network: displaced by another login, refused, or disconnected.",
      target: ["max(slsk_logged_in)", "logged in"],
      thresholds: [0.5, 1],
      invert: true,
    },
    {
      title: "Files shared",
      target: ["max(slsk_shared_files)", "files"],
      thresholds: [1, 1],
      invert: true,
    },
    {
      title: "Uploading now",
      target: ["max(slsk_uploads_active)", "active"],
      thresholds: [1000, 10000],
    },
    {
      title: "Upload queue",
      description: "Users waiting for a slot. Amber past 200, red past 1000.",
      target: ["max(slsk_uploads_queued)", "queued"],
      thresholds: [200, 1000],
    },
    {
      title: "Needs a person",
      description: "Albums in review or suspect.",
      target: [
        'sum(max by (status) (slsk_jobs{status=~"review|suspect"})) or vector(0)',
        "albums",
      ],
      thresholds: [1, 10],
    },
    {
      title: "Failed albums",
      target: ['max(slsk_jobs{status="failed"}) or vector(0)', "albums"],
      thresholds: [1, 5],
    },
    {
      title: "Given, ever",
      description:
        "Bytes sent to other users since slsk started keeping count.",
      unit: "bytes",
      target: ["max(slsk_lifetime_uploaded_bytes_total)", "given"],
      thresholds: [Number.MAX_VALUE, Number.MAX_VALUE],
    },
    {
      title: "Users served",
      description: "Distinct users an upload has finished to, ever.",
      target: ['max(slsk_served_users{window="all"})', "users"],
      thresholds: [Number.MAX_VALUE, Number.MAX_VALUE],
    },
  ],
);

/**
 * btrfs data share kept as two or more copies. Below 1 means some data exists
 * once: a conversion still running, or a pool that has lost its redundancy.
 */
const REDUNDANT_SHARE =
  'sum by (node) (node_btrfs_used_bytes{block_group_type="data",mode=~"raid1.*|raid10"}) / sum by (node) (node_btrfs_used_bytes{block_group_type="data"})';

/**
 * The btrfs pools and the jobs that look after them. The filesystem figures
 * come from node-exporter's btrfs collector; the scrub and snapshot figures
 * are written by those jobs into its textfile directory, since a CronJob has
 * no process left to scrape once it exits. Those are blank until each job has
 * run once.
 */
const storage = dashboard(
  "jaritanet-storage",
  "Storage",
  [
    {
      title: "Data by profile",
      unit: "bytes",
      description:
        "During a conversion to RAID1, single falls as RAID1 rises, which makes this the balance's progress bar. Once it is done only RAID1 should remain; single reappearing means data that exists on one disk only.",
      targets: [
        [
          'sum by (node, mode) (node_btrfs_used_bytes{block_group_type="data"})',
          "{{node}} {{mode}}",
        ],
      ],
    },
    {
      title: "Unallocated per disk",
      unit: "bytes",
      description: `Space btrfs has not yet given to any chunk, per disk. RAID1 needs room on two disks for every new chunk, so the second-emptiest disk is the real limit. ${DEVICE_LABEL_CAVEAT}`,
      targets: [
        ["node_btrfs_device_unused_bytes", "{{node}} {{btrfs_dev_device}}"],
      ],
    },
    {
      title: "Disk errors",
      description: `Read, write, flush, corruption and generation errors btrfs has counted per disk since the counters were last reset. They only go up; any step is worth a look, and a climbing one is a cable or a disk on its way out. ${DEVICE_LABEL_CAVEAT}`,
      targets: [
        [
          "sum by (node, btrfs_dev_device, type) (node_btrfs_device_errors_total)",
          "{{node}} {{btrfs_dev_device}} {{type}}",
        ],
      ],
    },
    {
      title: "Last scrub's errors",
      description:
        "Corrected errors were repaired from the other copy. Uncorrectable ones were bad on every copy, and the folders holding them are listed above.",
      targets: [["btrfs_scrub_errors", "{{mount}} {{kind}}"]],
    },
    {
      title: "Snapshots kept",
      description:
        "Read-only snapshots on disk. Flat at the retention count is normal; zero means there is nothing to restore from.",
      targets: [["btrfs_snapshots", "{{subvolume}}"]],
    },
  ],
  [
    {
      title: "Redundant data",
      unit: "percentunit",
      decimals: 1,
      invert: true,
      description:
        "Share of data stored on two disks. Anything under 100% exists on one disk only.",
      target: [REDUNDANT_SHARE, "{{node}}"],
      thresholds: [0.99, 1],
    },
    {
      title: "Disk errors",
      description: `Worst disk's btrfs error count. ${DEVICE_LABEL_CAVEAT}`,
      target: [
        "topk(1, sum by (node, btrfs_dev_device) (node_btrfs_device_errors_total))",
        "{{btrfs_dev_device}}",
      ],
      thresholds: [1, 10],
    },
    {
      title: "Damaged folders",
      description:
        "Folders holding a file the last scrub could not repair. Each one needs fetching again.",
      target: ["count(btrfs_scrub_damaged_folder) or vector(0)", "folders"],
      thresholds: [0.5, 1],
    },
    {
      title: "Since last scrub",
      unit: "s",
      description:
        "The scrub runs monthly. Past five weeks it has stopped running. Blank until the first one finishes.",
      target: ["time() - max(btrfs_scrub_last_run_timestamp_seconds)", "ago"],
      thresholds: [35 * 24 * 3600, 40 * 24 * 3600],
    },
    {
      title: "Since last snapshot",
      unit: "s",
      description:
        "Snapshots are nightly. Past a day and a bit, one was missed.",
      target: ["time() - max(btrfs_snapshot_last_timestamp_seconds)", "ago"],
      thresholds: [26 * 3600, 50 * 3600],
    },
    {
      title: "Fullest pool",
      unit: "percent",
      description:
        "btrfs needs free space to balance into, including the balance that adds a disk. Add one before red.",
      target: [
        'topk(1, 100 - (node_filesystem_avail_bytes{fstype="btrfs"} / node_filesystem_size_bytes{fstype="btrfs"} * 100))',
        "{{mountpoint}}",
      ],
      thresholds: [80, 90],
    },
  ],
  [
    {
      title: "Damaged folders",
      description:
        "Folders holding a file the last scrub found bad on every copy. Fetch each one again; restoring from a snapshot will not help, because a snapshot shares the damaged blocks.",
      exprs: ["btrfs_scrub_damaged_folder"],
      columns: { folder: "Folder" },
      noValue: "Nothing damaged at the last scrub",
    },
  ],
);

/**
 * kōan's push relay. What it is doing, without anything it handles: it logs no
 * token, handle or caller, so these counts and its breakers are the whole view.
 * A held gateway is the thing to look at first: Apple is refusing the relay's
 * key, and nothing but one probe a minute reaches Apple until it clears.
 */
const pushRelay = dashboard(
  "jaritanet-push-relay",
  "Push relay",
  [
    {
      title: "Requests by route and outcome",
      description:
        "limited is a quota; unavailable is the relay or Apple unable to take it now, a held gateway included; gone is a revoked, expired or uninstalled device.",
      unit: "reqps",
      busy: true,
      targets: [
        [
          "sum by (route, outcome) (rate(koan_relay_requests_total[$__rate_interval]))",
          "{{route}} {{outcome}}",
        ],
      ],
    },
    {
      title: "Pushes Apple accepted, by kind",
      unit: "reqps",
      targets: [
        [
          "sum by (kind) (rate(koan_relay_pushes_sent_total[$__rate_interval]))",
          "{{kind}}",
        ],
      ],
    },
    {
      title: "Proofs at registration",
      description:
        "Refused is a token Apple has never issued: a made-up registration, or a stale one. A rising refused line is someone probing the relay.",
      targets: [
        [
          "sum by (answer) (increase(koan_relay_proofs_total[1h]))",
          "{{answer}} / h",
        ],
      ],
    },
    {
      title: "Waiting on Apple",
      targets: [["max(koan_relay_apns_in_flight)", "in flight"]],
    },
    {
      title: "Revocations held",
      description:
        "Devices in the revocation table: revoked by the app, or found gone by Apple. Kept a year.",
      targets: [["max(koan_relay_revocations)", "devices"]],
    },
    {
      title: "Callers counted",
      description:
        "Entries the quota limiters hold, swept as they idle. Near the relay's max_tracked, callers it has no count for are refused.",
      targets: [
        ["max(koan_relay_tracked_devices)", "devices"],
        ["max(koan_relay_tracked_callers)", "callers"],
      ],
    },
  ],
  [
    {
      title: "Production gateway held",
      description:
        "1: Apple refuses the relay's credential on the production gateway, so TestFlight and App Store phones get nothing. See the relay's log.",
      target: ["max(koan_relay_production_held)", "production"],
      thresholds: [0.5, 0.5],
    },
    {
      title: "Sandbox gateway held",
      description: "1: the same, for development builds.",
      target: ["max(koan_relay_sandbox_held)", "sandbox"],
      thresholds: [0.5, 0.5],
    },
    {
      title: "Refused proofs, last hour",
      target: [
        'sum(increase(koan_relay_proofs_total{answer="refused"}[1h])) or vector(0)',
        "refused",
      ],
      thresholds: [10, 100],
    },
  ],
);

/** Filename → dashboard JSON, as Grafana's file provisioner wants it. */
export function dashboardFiles() {
  return Object.fromEntries(
    [
      overview,
      disks,
      diskIoByApp,
      nodes,
      edge,
      soulseek,
      storage,
      pushRelay,
    ].map((d) => [`${d.uid}.json`, JSON.stringify(d, null, 2)]),
  );
}
