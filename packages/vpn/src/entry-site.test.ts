import { describe, expect, it } from "vitest";
import { entrySiteRouting } from "./entry-site.ts";
import { EntrySiteConfSchema } from "./entry-site.schemas.ts";

const site = { hostname: "pub.example", redirect: "https://brewery.example/p" };

describe("EntrySiteConfSchema", () => {
  it("only redirects to https", () => {
    expect(EntrySiteConfSchema.parse(site)).toEqual(site);
    expect(() =>
      EntrySiteConfSchema.parse({
        ...site,
        redirect: "http://brewery.example",
      }),
    ).toThrow();
  });
});

describe("entrySiteRouting", () => {
  it("answers both names with one certificate, kept as the default", () => {
    const { http, tls } = entrySiteRouting(site);
    const domain = { main: "pub.example", sans: ["www.pub.example"] };
    expect(http.routers.site.rule).toBe(
      "Host(`pub.example`) || Host(`www.pub.example`)",
    );
    expect(http.routers.site.tls.domains).toEqual([domain]);
    expect(tls.stores.default.defaultGeneratedCert.domain).toEqual(domain);
  });
});
