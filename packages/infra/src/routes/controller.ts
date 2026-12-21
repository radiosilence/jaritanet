import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { NodeInfo } from "./pods.ts";
import { reconcile } from "./routes.ts";

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount/";
async function nodes(query = "") {
  const response = await fetch(
    "https://" + process.env.KUBERNETES_SERVICE_HOST + "/api/v1/nodes" + query,
    {
      headers: {
        Authorization:
          "Bearer " + fs.readFileSync(serviceAccount + "token", "utf8"),
      },
      redirect: "error",
      signal: AbortSignal.timeout(query ? 40000 : 10000),
    },
  );
  if (!response.ok || response.status === 206)
    throw new Error("Node API returned " + response.status);
  return response;
}

// Watch only as a wake-up signal. Always re-list after changes, a lost
// watch or a quiet interval (NetBird can drift without a Node event).
async function sync() {
  const list = (await (await nodes()).json()) as {
    items: NodeInfo[];
    metadata: { resourceVersion: string; continue?: string };
  };
  const version = list.metadata.resourceVersion;
  if (!version || list.metadata.continue)
    throw new Error("Incomplete Node list");
  await reconcile(
    list.items,
    fs.readFileSync("/credentials/token", "utf8").trim(),
    process.env.APPLY === "true" ? "repair" : "preview",
    process.env.HOST,
  );
  const watch = await nodes(
    "?watch=true&timeoutSeconds=30&resourceVersion=" +
      encodeURIComponent(version),
  );
  const reader = watch.body!.getReader();
  await reader.read();
  await reader.cancel();
}

export async function cycle(delay: number) {
  try {
    await sync();
    return 1000;
  } catch (error) {
    delay = Math.min(delay * 2, 60000);
    process.stderr.write(
      [
        "Route sync failed, retry in",
        delay,
        "ms",
        error instanceof Error ? error.message : "unknown error",
      ].join(" ") + "\n",
    );
  }
  return delay;
}

if (import.meta.main) {
  let delay = 1000;
  // Serialize reconciliations and back off before retrying.
  /* oxlint-disable no-await-in-loop */
  for (;;) {
    delay = await cycle(delay);
    await sleep(delay);
  }
}
