import { describe, expect, it } from "vitest";
import { clientAddressOf } from "../../src/adapters/node/client-address.js";
import { readServerConfig } from "../../src/adapters/node/config.js";
import { ConfigurationError } from "../../src/core/index.js";
import { brokerSettings } from "../support/fake-token-broker.js";

const minimal = {
  RELAY_ORIGIN: "https://relay.example.com",
  POSTGRES_URL: "postgres://user:hidden@db.example.com/relay",
  PROVIDER_TOKEN_KEYS: "hidden",
};

describe("the server's configuration", () => {
  it("has defaults that trust no header and send nothing", () => {
    expect(readServerConfig({ ...minimal, CLIENT_IP_HEADER: "" })).toEqual({
      origin: minimal.RELAY_ORIGIN,
      standby: false,
      postgresUrl: minimal.POSTGRES_URL,
      providerTokenKeys: "hidden",
      fcm: null,
      host: undefined,
      port: 8080,
      clientAddress: { header: null, trustedHops: 1 },
      keyRotationIntervalMillis: 900_000,
      shutdownGraceMillis: 25_000,
    });
  });

  it.each([
    [{ RELAY_ORIGIN: "" }],
    [{ POSTGRES_URL: undefined }],
    [{ PROVIDER_TOKEN_KEYS: undefined }],
    [{ FCM_SERVICE_ACCOUNT: "hidden" }],
    [{ FCM_ANDROID_PACKAGE: "com.example.app" }],
    [{ PORT: "65536" }],
    [{ PORT: "hidden" }],
    [{ CLIENT_IP_HEADER: "not a header" }],
    [{ CLIENT_IP_TRUSTED_HOPS: "2" }],
    [{ CLIENT_IP_HEADER: "X-Forwarded-For", CLIENT_IP_TRUSTED_HOPS: "0" }],
    [{ SHUTDOWN_GRACE_SECONDS: "-1" }],
    [{ RELAY_STANDBY: "hidden" }],
    [{ RELAY_STANDBY: "TRUE" }],
  ])("is refused with %j, without its values", (change) => {
    const read = () => readServerConfig({ ...minimal, ...change });
    expect(read).toThrow(ConfigurationError);
    expect(read).not.toThrow(/hidden/);
  });
});

describe("RELAY_STANDBY", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["true", true],
    ["1", true],
  ])("%j means %s", (value, standby) => {
    const config = readServerConfig({ ...minimal, RELAY_STANDBY: value });
    expect(config.standby).toBe(standby);
  });
});

describe("how the server gets access tokens", () => {
  it("is a service account or a token broker, never both", () => {
    const androidPackage = "com.example.app";
    const account = { FCM_SERVICE_ACCOUNT: "hidden" };
    const read = (change: object) =>
      readServerConfig({ ...minimal, ...change }).fcm;
    expect(read({ ...account, FCM_ANDROID_PACKAGE: androidPackage })).toEqual({
      mode: "service_account",
      serviceAccount: "hidden",
      androidPackage,
    });
    expect(read(brokerSettings("w1"))).toMatchObject({
      mode: "token_broker",
      androidPackage,
    });
    const both = () => read({ ...account, ...brokerSettings("w1") });
    expect(both).toThrow(ConfigurationError);
    expect(both).not.toThrow(/hidden/);
    expect(() => read({ FCM_PROJECT_ID: "example" })).toThrow(ConfigurationError);
  });
});

describe("the client's address", () => {
  const header = "X-Forwarded-For";
  const forwarded = new Headers({
    [header]: "203.0.113.9, 198.51.100.7,192.0.2.1",
  });

  it("is the connection's without a configured header", () => {
    const config = { header: null, trustedHops: 1 };
    expect(clientAddressOf(forwarded, "192.0.2.50", config)).toBe("192.0.2.50");
    expect(clientAddressOf(forwarded, undefined, config)).toBeNull();
  });

  it("is what the operator's own proxies added", () => {
    const of = (trustedHops: number) =>
      clientAddressOf(forwarded, "192.0.2.50", { header, trustedHops });
    expect(of(1)).toBe("192.0.2.1");
    expect(of(2)).toBe("198.51.100.7");
    expect(of(4)).toBeNull();
  });

  it("is that of the last header if it was repeated", () => {
    const headers = new Headers({ [header]: "203.0.113.9" });
    headers.append(header, "2001:db8::1");
    expect(
      clientAddressOf(headers, "192.0.2.50", { header, trustedHops: 1 }),
    ).toBe("2001:db8::1");
  });

  it("is unknown, and not the proxy's, without a usable entry", () => {
    for (const headers of [{}, { [header]: "" }, { [header]: "unknown" }]) {
      expect(
        clientAddressOf(new Headers(headers), "192.0.2.50", {
          header,
          trustedHops: 1,
        }),
      ).toBeNull();
    }
  });
});
