import { afterEach, describe, expect, test } from "bun:test";
import { assertSafeUrl, UnsafeUrlError } from "../../src/core/http/safe-url";
import { runMigrations } from "../../src/core/migrations";
import { generateVapidKeys } from "../../src/core/web-push/keys";
import { createWebPushDeviceRepository } from "../../src/core/web-push/repository";
import { sendWebPush } from "../../src/core/web-push/send";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

function setupDb(): TestDatabase {
  const database = createTestDatabase("cevarr-web-push-");
  databases.push(database);
  runMigrations(database.db, loadCoreMigrations());
  database.db.run(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES ('u1', 'alice', 'h', '2026-01-01')",
  );
  database.db.run(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES ('u2', 'bob', 'h', '2026-01-01')",
  );
  return database;
}

const SUBSCRIPTION_KEYS = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

const PUBLIC_DNS = async (): Promise<readonly string[]> => ["93.184.216.34"];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

describe("web_push_devices repository", () => {
  test("upserts by endpoint, tracks usage, deletes, and cascades on user delete", () => {
    const { db } = setupDb();
    const devices = createWebPushDeviceRepository(db);

    const first = devices.upsertDevice({
      userId: "u1",
      endpoint: "https://push.example.net/device-1",
      ...SUBSCRIPTION_KEYS,
      label: "Phone",
    });
    expect(first.label).toBe("Phone");
    expect(first.lastUsedAt).toBeNull();

    // Re-subscribing the same endpoint updates keys/owner instead of duplicating.
    const updated = devices.upsertDevice({
      userId: "u2",
      endpoint: "https://push.example.net/device-1",
      p256dh: SUBSCRIPTION_KEYS.p256dh,
      auth: "AAAAAAAAAAAAAAAAAAAAAA",
      label: "Tablet",
    });
    expect(updated.id).toBe(first.id);
    expect(updated.userId).toBe("u2");
    expect(updated.label).toBe("Tablet");
    expect(devices.listDevicesForUser("u1")).toEqual([]);
    expect(devices.listDevicesForUser("u2")).toHaveLength(1);

    devices.markDeviceUsed(updated.id, "2026-01-02T00:00:00.000Z");
    expect(devices.findDeviceById(updated.id)?.lastUsedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(devices.findDeviceByEndpoint(updated.endpoint)?.id).toBe(updated.id);

    // Same user refreshing keys/label keeps lastUsedAt; switching owner clears it.
    const sameOwner = devices.upsertDevice({
      userId: "u2",
      endpoint: "https://push.example.net/device-1",
      p256dh: SUBSCRIPTION_KEYS.p256dh,
      auth: SUBSCRIPTION_KEYS.auth,
      label: "Tablet Updated",
    });
    expect(sameOwner.lastUsedAt).toBe("2026-01-02T00:00:00.000Z");
    const newOwner = devices.upsertDevice({
      userId: "u1",
      endpoint: "https://push.example.net/device-1",
      p256dh: SUBSCRIPTION_KEYS.p256dh,
      auth: SUBSCRIPTION_KEYS.auth,
      label: "Reassigned",
    });
    expect(newOwner.lastUsedAt).toBeNull();
    // Move back to u2 so deleting u1 cascades only u1's device.
    devices.upsertDevice({
      userId: "u2",
      endpoint: "https://push.example.net/device-1",
      p256dh: SUBSCRIPTION_KEYS.p256dh,
      auth: SUBSCRIPTION_KEYS.auth,
      label: "Back to u2",
    });

    const second = devices.upsertDevice({
      userId: "u1",
      endpoint: "https://push.example.net/device-2",
      ...SUBSCRIPTION_KEYS,
    });
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(devices.findDeviceById(second.id)).toBeNull();
    expect(devices.deleteDevice(updated.id)).toBe(true);
    expect(devices.deleteDeviceByEndpoint("https://push.example.net/missing")).toBe(false);
  });
});

describe("sendWebPush and shared SSRF guard", () => {
  test("rejects non-https, credentialed, private, loopback, and trailing-dot localhost URLs", async () => {
    const keys = await generateVapidKeys();
    let calls = 0;
    const fakeFetch = async (): Promise<Response> => {
      calls += 1;
      return new Response(null, { status: 201 });
    };

    const unsafeEndpoints = [
      "http://push.example.net/a",
      "https://localhost/a",
      "https://sub.localhost./a",
      "https://127.0.0.1/a",
      "https://10.0.0.1/a",
      "https://100.64.0.1/a",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.0.1/a",
      "https://192.168.1.1/a",
      "https://[::1]/a",
      "https://[::ffff:127.0.0.1]/a",
      "https://[fe80::1]/a",
      "https://user:pass@93.184.216.34/a",
    ];
    const results = await Promise.all(
      unsafeEndpoints.map(async (endpoint) => ({
        endpoint,
        result: await sendWebPush({
          subscription: { endpoint, ...SUBSCRIPTION_KEYS },
          payload: "hello",
          keys,
          subject: "mailto:admin@example.com",
          fetch: fakeFetch,
          resolveHost: PUBLIC_DNS,
        }),
      })),
    );
    for (const { endpoint, result } of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.gone).toBe(false);
        expect(result.passing).toBe(false);
        expect(result.reason).not.toContain(endpoint);
        expect(result.reason).not.toContain(keys.privateKey);
      }
    }

    const privateDns = await sendWebPush({
      subscription: { endpoint: "https://internal.example.test/secret", ...SUBSCRIPTION_KEYS },
      payload: "hello",
      keys,
      subject: "mailto:admin@example.com",
      fetch: fakeFetch,
      resolveHost: async () => ["93.184.216.34", "10.0.0.5"],
    });
    expect(privateDns).toEqual({
      ok: false,
      status: null,
      gone: false,
      passing: false,
      reason: "The push endpoint URL is not safe.",
    });

    const failingDns = await sendWebPush({
      subscription: { endpoint: "https://missing.example.test/secret", ...SUBSCRIPTION_KEYS },
      payload: "hello",
      keys,
      subject: "mailto:admin@example.com",
      fetch: fakeFetch,
      resolveHost: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(failingDns.ok).toBe(false);
    if (!failingDns.ok) {
      expect(failingDns.passing).toBe(true);
      expect(failingDns.reason).not.toContain("missing.example.test");
    }

    await expect(assertSafeUrl(new URL("https://localhost./x"))).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(calls).toBe(0);
  });

  test("posts encrypted aes128gcm payload with manual redirects and classifies responses", async () => {
    const keys = await generateVapidKeys();
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const responses = [201, 302, 404, 410, 429, 503, 400];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else {
        url = input instanceof URL ? input.href : input.url;
      }
      seen.push({ url, init });
      const status = responses.shift() ?? 500;
      const headers = status === 302 ? { location: "https://127.0.0.1/evil" } : undefined;
      return new Response(null, { status, headers });
    };
    const send = async (endpoint = "https://push.example.net/secret-endpoint"): ReturnType<typeof sendWebPush> =>
      sendWebPush({
        subscription: { endpoint, ...SUBSCRIPTION_KEYS },
        payload: JSON.stringify({ title: "Ready" }),
        keys,
        subject: "mailto:admin@example.com",
        fetch: fakeFetch,
        resolveHost: PUBLIC_DNS,
      });

    expect(await send()).toEqual({ ok: true, status: 201 });
    const headers = new Headers(seen[0]?.init?.headers);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("authorization")).toStartWith("vapid t=");
    expect(headers.get("authorization")).not.toContain(keys.privateKey);
    expect(seen[0]?.init?.redirect).toBe("manual");

    const redirected = await send();
    expect(redirected).toMatchObject({ ok: false, status: 302, gone: false, passing: false });
    expect(seen).toHaveLength(2);

    expect(await send()).toMatchObject({ ok: false, status: 404, gone: true, passing: false });
    expect(await send()).toMatchObject({ ok: false, status: 410, gone: true, passing: false });
    expect(await send()).toMatchObject({ ok: false, status: 429, gone: false, passing: true });
    expect(await send()).toMatchObject({ ok: false, status: 503, gone: false, passing: true });
    expect(await send()).toMatchObject({ ok: false, status: 400, gone: false, passing: false });

    const thrown = await sendWebPush({
      subscription: { endpoint: "https://push.example.net/secret-endpoint", ...SUBSCRIPTION_KEYS },
      payload: "x",
      keys,
      subject: "mailto:admin@example.com",
      resolveHost: PUBLIC_DNS,
      fetch: async () => {
        throw new Error(`connect failed https://push.example.net/secret-endpoint ${keys.privateKey}`);
      },
    });
    expect(thrown).toEqual({
      ok: false,
      status: null,
      gone: false,
      passing: true,
      reason: "Push service could not be reached.",
    });
  });

  test("returns permanent failure without throwing on bad subscription keys and lets device loops continue", async () => {
    const keys = await generateVapidKeys();
    const offCurveBytes = new Uint8Array(65);
    offCurveBytes[0] = 0x04;
    offCurveBytes[1] = 0x01;
    const offCurveKey = Buffer.from(offCurveBytes).toString("base64url");
    let calls = 0;
    const fakeFetch = async (): Promise<Response> => {
      calls += 1;
      return new Response(null, { status: 201 });
    };
    const badSubscriptions = [
      { endpoint: "https://push.example.net/bad-1", p256dh: "abc", auth: SUBSCRIPTION_KEYS.auth },
      { endpoint: "https://push.example.net/bad-2", p256dh: SUBSCRIPTION_KEYS.p256dh, auth: "short" },
      { endpoint: "https://push.example.net/bad-3", p256dh: offCurveKey, auth: SUBSCRIPTION_KEYS.auth },
    ];
    for (const subscription of badSubscriptions) {
      // eslint-disable-next-line eslint/no-await-in-loop -- verifies each malformed key resolves sequentially
      const result = await sendWebPush({
        subscription,
        payload: "hello",
        keys,
        subject: "mailto:admin@example.com",
        fetch: fakeFetch,
        resolveHost: PUBLIC_DNS,
      });
      expect(result).toEqual({
        ok: false,
        status: null,
        gone: false,
        passing: false,
        reason: "The push subscription keys are invalid.",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(keys.privateKey);
      }
    }
    expect(calls).toBe(0);

    const [firstBad] = badSubscriptions;
    if (firstBad === undefined) {
      throw new Error("missing bad subscription");
    }
    const targets = [firstBad, { endpoint: "https://push.example.net/good", ...SUBSCRIPTION_KEYS }];
    const outcomes = [];
    for (const subscription of targets) {
      // eslint-disable-next-line eslint/no-await-in-loop -- simulates sequential multi-device delivery loop
      const outcome = await sendWebPush({
        subscription,
        payload: "hello",
        keys,
        subject: "mailto:admin@example.com",
        fetch: fakeFetch,
        resolveHost: PUBLIC_DNS,
      });
      outcomes.push(outcome);
    }
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, true]);
    expect(calls).toBe(1);
  });
});
