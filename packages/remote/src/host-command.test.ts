import * as pulumi from "@pulumi/pulumi";
import { expect, it } from "vitest";
import { createHostCommand } from "./host-command.ts";

it("replaces the command when its script, input or a trigger changes, since an update runs nothing", async () => {
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: ({ inputs, name }) => ({ id: name, state: inputs }),
  });
  let options: pulumi.CustomResourceOptions = {};
  let props: unknown;
  createHostCommand(
    "test",
    {
      connection: {
        host: pulumi.output("192.0.2.1"),
        hostKey: "ssh-ed25519 AAAA",
        privateKey: pulumi.output("key"),
        user: "root",
      },
      create: "apt-get update",
    },
    {
      transformations: [
        (resource) => {
          options = resource.opts;
          props = resource.props;
          return undefined;
        },
      ],
    },
  );
  // The provider's own class adds the triggers. The connection is not among them.
  expect(options.replaceOnChanges?.toSorted()).toEqual([
    "create",
    "stdin",
    "triggers[*]",
  ]);
  expect(props).toMatchObject({
    create: "apt-get update",
    update: "cat >/dev/null",
  });
});
