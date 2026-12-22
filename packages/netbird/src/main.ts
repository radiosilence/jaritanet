import { execFileSync } from "node:child_process";
import * as pulumi from "@pulumi/pulumi";
import * as z from "zod";
import { groups, policies, routes } from "./account.ts";
import { podRoutes } from "./nodes.ts";
import { Provider, Resource } from "./provider.ts";
import { Accounts, settingsUpdate } from "./settings.ts";

const Live = z.array(
  z.object({
    id: z.string(),
    name: z.string().optional(),
    network_id: z.string().optional(),
    enabled: z.boolean().optional(),
    peers: z.array(z.object({ id: z.string() })).nullish(),
  }),
);

export default async function () {
  // Set to rehearse against a disposable server.
  const managementUrl = process.env.NB_MANAGEMENT_URL ?? "https://bird.blit.cc";
  const request = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${managementUrl}/api/${path}`, {
      ...init,
      headers: {
        Authorization: `Token ${process.env.NB_PAT}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(
        `NetBird answered ${response.status} to ${init?.method ?? "GET"} ${path.split("/")[0]}`,
      );
    }
    return response.json();
  };
  const list = async (kind: string) => Live.parse(await request(kind));
  const [livePeers, liveGroups, livePolicies, liveRoutes] = await Promise.all([
    list("peers"),
    list("groups"),
    list("policies"),
    list("routes"),
  ]);
  const main = new pulumi.StackReference("organization/jaritanet/main");
  const kubeconfig = await main.getOutputDetails("kubeconfig");
  // Through cat because Node's stdin for a child is a socket, which Linux cannot
  // open as /dev/stdin. A pipe it can.
  const nodes = execFileSync(
    "sh",
    ["-c", "cat | kubectl --kubeconfig /dev/stdin get nodes -o json"],
    {
      encoding: "utf8",
      input: z.string().parse(kubeconfig.secretValue),
      // Not the main stack's secrets, which are in this process's environment.
      // Without HOME kubectl leaves its cache in the working directory.
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeout: 20_000,
    },
  );
  const allRoutes = [...routes, ...podRoutes(JSON.parse(nodes))];

  const peer = (name: string) => {
    const [found, ...others] = livePeers.filter((p) => p.name === name);
    if (!found || others.length > 0) {
      throw new Error(`NetBird does not have exactly one peer named ${name}`);
    }
    return found.id;
  };

  // Each declaration adopts the live object of its name, or makes one. Nothing is
  // ever deleted: protect refuses a declaration that is gone, and retainOnDelete
  // covers what it does not, a name that has moved to another object.
  const provider = new Provider("netbird", { managementUrl });
  const adopted = new Set<string>();
  const adopt = (live?: { id: string }) => {
    if (live) adopted.add(live.id);
    return {
      provider,
      protect: true,
      retainOnDelete: true,
      import: live?.id,
    };
  };

  const groupIds = new Map<string, pulumi.Input<string>>();
  for (const [name, members] of Object.entries(groups)) {
    const live = liveGroups.find((g) => g.name === name);
    const current = live?.peers?.map(({ id }) => id) ?? [];
    // Left out for a group managed in the dashboard, which keeps its members.
    // The provider compares the others in order, and the server keeps its own.
    const wanted = members?.map(peer);
    const peers = wanted && [
      ...current.filter((id) => wanted.includes(id)),
      ...wanted.filter((id) => !current.includes(id)),
    ];
    const args = { name, peers };
    groupIds.set(name, new Resource("Group", name, args, adopt(live)).id);
  }
  const group = (name: string) => {
    const id =
      groupIds.get(name) ?? liveGroups.find((g) => g.name === name)?.id;
    if (!id) throw new Error(`NetBird has no group named ${name}`);
    return id;
  };

  for (const [name, policy] of Object.entries(policies)) {
    const { from, to, description, enabled = true, ruleName, ...rule } = policy;
    const args = {
      name,
      description,
      enabled,
      rules: [
        {
          ...rule,
          name: ruleName ?? name,
          description,
          action: "accept",
          enabled: true,
          sources: [group(from)],
          destinations: [group(to)],
        },
      ],
    };
    const live = livePolicies.find((p) => p.name === name);
    new Resource("Policy", name, args, adopt(live));
  }

  for (const route of allRoutes) {
    const args = {
      ...route,
      peer: peer(route.peer),
      groups: [group("Jaritanet servers")],
      metric: 100,
      enabled: true,
      keepRoute: false,
      masquerade: false,
      skipAutoApply: false,
    };
    const live = liveRoutes.find((r) => r.network_id === route.networkId);
    new Resource("Route", route.networkId, args, adopt(live));
  }

  const [account] = Accounts.parse(await request("accounts"));
  const update = settingsUpdate(account.settings);
  if (update) {
    const names = update.names.join(", ");
    if (pulumi.runtime.isDryRun()) {
      pulumi.log.warn(`would change the account settings: ${names}`);
    } else {
      await request(`accounts/${account.id}`, {
        method: "PUT",
        body: JSON.stringify({ settings: update.settings }),
      });
      pulumi.log.info(`changed the account settings: ${names}`);
    }
  }

  // By id, because CI's logs are public and a name could be a device's.
  for (const { id, enabled } of [...livePolicies, ...liveRoutes]) {
    if (enabled && !adopted.has(id)) {
      pulumi.log.warn(`${id} is live and not in account.ts`);
    }
  }
}
