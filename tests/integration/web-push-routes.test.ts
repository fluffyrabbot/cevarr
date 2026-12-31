import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers, setMemberEnabled } from "../../src/core/auth/members";
import { fieldKey } from "../../src/core/notifications/settings";
import { concatBytes, fromBase64Url, toBase64Url, toBytes } from "../../src/core/web-push/base64";
import { p256PublicJwk, WEB_PUSH_PRIVATE_KEY, WEB_PUSH_PUBLIC_KEY } from "../../src/core/web-push/keys";
import { createLogger } from "../../src/core/logging";
import { createWebPushDeviceRepository } from "../../src/core/web-push/repository";
import { MAX_DEVICES_PER_USER, sendMemberPush } from "../../src/core/web-push/service";
import { collectingSink } from "../fixtures/logs";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp, Page } from "../fixtures/library-app";
import { startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";
import { setNumber, tmdb } from "../fixtures/requests";

const PUBLIC_DIR = path.join(import.meta.dir, "../../public");
const PUBLIC_DNS = async (): Promise<readonly string[]> => ["93.184.216.34"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  await Promise.all(receivers.splice(0).map(async (receiver) => receiver.stop()));
});

interface TestSubscription {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly privateKey: string;
}

interface CapturedPush {
  readonly url: string;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly headers: Headers;
}

interface TestMember {
  readonly id: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly read: (route: string) => Promise<Page>;
  readonly post: (
    route: string,
    form: readonly (readonly [string, string])[],
    extraHeaders?: Readonly<Record<string, string>>,
  ) => Promise<Response>;
}

interface Setup {
  readonly app: LibraryApp;
  readonly sam: TestMember;
  readonly kim: TestMember;
  readonly captured: CapturedPush[];
  readonly pushResponses: number[];
  readonly waitForPushes: (count: number) => Promise<CapturedPush[]>;
}

async function generateTestSubscription(endpoint: string): Promise<TestSubscription> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicBytes = toBytes(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const auth = new Uint8Array(16);
  crypto.getRandomValues(auth);
  return {
    endpoint,
    p256dh: toBase64Url(publicBytes),
    auth: toBase64Url(auth),
    privateKey: jwk.d ?? "",
  };
}

async function hmac(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBytes(await crypto.subtle.sign("HMAC", key, data));
}

async function decryptJsonPush(
  body: Uint8Array<ArrayBuffer>,
  subscription: TestSubscription,
): Promise<{ title: string; body: string; url: string }> {
  const salt = toBytes(body.subarray(0, 16));
  const keyLen = body[20] ?? 0;
  const asPublic = toBytes(body.subarray(21, 21 + keyLen));
  const ciphertext = toBytes(body.subarray(21 + keyLen));
  const uaPublic = fromBase64Url(subscription.p256dh);
  const uaPrivate = await crypto.subtle.importKey(
    "jwk",
    { ...p256PublicJwk(uaPublic), d: subscription.privateKey, ext: false },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const asPeer = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = toBytes(await crypto.subtle.deriveBits({ name: "ECDH", public: asPeer }, uaPrivate, 256));
  const prkKey = await hmac(fromBase64Url(subscription.auth), ecdhSecret);
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikmInput = concatBytes(keyInfo, Uint8Array.of(1));
  const ikmBlock = await hmac(prkKey, ikmInput);
  const ikm = toBytes(ikmBlock.subarray(0, 32));
  const prk = await hmac(salt, ikm);
  const cekInfo = encoder.encode("Content-Encoding: aes128gcm\0");
  const cekBlock = await hmac(prk, concatBytes(cekInfo, Uint8Array.of(1)));
  const cek = toBytes(cekBlock.subarray(0, 16));
  const nonceInfo = encoder.encode("Content-Encoding: nonce\0");
  const nonceBlock = await hmac(prk, concatBytes(nonceInfo, Uint8Array.of(1)));
  const nonce = toBytes(nonceBlock.subarray(0, 12));
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = toBytes(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, ciphertext),
  );
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0) {
    end -= 1;
  }
  return JSON.parse(decoder.decode(padded.subarray(0, end))) as { title: string; body: string; url: string };
}

async function waitForLength(items: readonly unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (items.length < count && Date.now() < deadline) {
    // eslint-disable-next-line eslint/no-await-in-loop -- polls in-memory fake push capture
    await Bun.sleep(10);
  }
}

async function boot(): Promise<Setup> {
  const captured: CapturedPush[] = [];
  const pushResponses: number[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else {
      url = input instanceof URL ? input.href : input.url;
    }
    const body = init?.body instanceof Uint8Array ? toBytes(init.body) : new Uint8Array(0);
    captured.push({ url, body, headers: new Headers(init?.headers) });
    return new Response(null, { status: pushResponses.shift() ?? 201 });
  };

  const app = await bootLibraryApp({
    metadata: tmdb(),
    publicDir: PUBLIC_DIR,
    webPush: { fetch: fakeFetch, resolveHost: PUBLIC_DNS },
  });
  apps.push(app);
  const auth = createAuthService();
  await auth.createAdmin(app.db, "admin", "correct-horse");
  await addMember(app.db, "kim", "first-secret");
  await addMember(app.db, "sam", "first-secret");
  const members = listMembers(app.db).map((member): TestMember => {
    const headers = { cookie: `cevarr_session=${auth.createSession(app.db, member.id).sessionId}` };
    const read = async (route: string): Promise<Page> => app.get(route, headers);
    return {
      id: member.id,
      headers,
      read,
      post: async (route, form, extraHeaders = {}) => app.post(route, form, { ...headers, ...extraHeaders }),
    };
  });
  const [kim, sam] = members;
  if (kim === undefined || sam === undefined) {
    throw new Error("missing members");
  }
  const waitForPushes = async (count: number): Promise<CapturedPush[]> => {
    await waitForLength(captured, count);
    return captured;
  };
  return { app, sam, kim, captured, pushResponses, waitForPushes };
}

async function enableWebPush(app: LibraryApp, subject = "mailto:admin@example.com"): Promise<Response> {
  return app.post("/settings/notifications/web-push", [
    ["enabled", "on"],
    ["subject", subject],
  ]);
}

describe("Web Push off means off", () => {
  test("hides card, script, VAPID keys, service worker, and member push routes while disabled", async () => {
    const { app, sam, captured } = await boot();

    const adminSettings = await app.get("/settings?section=notifications");
    expect(adminSettings.html).toContain("Browser notifications");
    expect(adminSettings.html).toContain(">off<");
    expect(adminSettings.html).not.toContain("webPush.privateKey");

    const accountResponse = await sam.read("/account");
    const accountHtml = accountResponse.html;
    expect(accountHtml).not.toContain("Notifications in this browser");
    expect(accountHtml).not.toContain("/js/web-push.js");
    expect(accountHtml).not.toContain("/account/push");
    expect(accountHtml).not.toContain("data-vapid-key");

    const memberSw = await sam.read("/sw.js");
    expect(memberSw.status).toBe(404);
    const adminSw = await app.get("/sw.js");
    expect(adminSw.status).toBe(404);
    const pushRes = await sam.post("/account/push", []);
    expect(pushRes.status).toBe(404);
    const removeRes = await sam.post("/account/push/remove", [["id", "1"]]);
    expect(removeRes.status).toBe(404);
    const testRes = await sam.post("/account/push/test", []);
    expect(testRes.status).toBe(404);

    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "12"],
    ]);
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.addFile(itemId, "12.mkv");
    app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await Bun.sleep(40);
    expect(captured).toEqual([]);
  });
});

describe("admin settings and service worker", () => {
  test("validates subject, generates keys once, never leaks private key, and turns off cleanly", async () => {
    const { app, sam } = await boot();

    const bad = await enableWebPush(app, "http://insecure.example.com");
    expect(flashOf(bad)).toContain("Not saved.");
    const swOff = await sam.read("/sw.js");
    expect(swOff.status).toBe(404);

    const enabled = await enableWebPush(app, "mailto:admin@example.com");
    expect(flashOf(enabled)).toContain("Browser notifications are on.");
    const privateKey = app.settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";
    const publicKey = app.settings.get(WEB_PUSH_PUBLIC_KEY) ?? "";
    expect(privateKey).not.toBe("");
    expect(publicKey).not.toBe("");

    const settingsResponse = await app.get("/settings?section=notifications");
    const settingsHtml = settingsResponse.html;
    expect(settingsHtml).toContain(">on<");
    expect(settingsHtml).not.toContain(privateKey);
    expect(settingsHtml).not.toContain(publicKey);

    const swResponse = await sam.read("/sw.js");
    expect(swResponse.status).toBe(200);
    expect(swResponse.response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(swResponse.response.headers.get("cache-control")).toBe("no-store");
    const swText = swResponse.html;
    expect(swText).toContain('addEventListener("push"');
    expect(swText).toContain('addEventListener("notificationclick"');
    expect(swText).not.toContain('addEventListener("fetch"');
    expect(swText).not.toContain("caches.");
    expect(swText).toContain("new URL(winUrl).origin === globalThis.location.origin");
    expect(swText).toContain(String.raw`!value.includes("\\")`);

    const accountRes = await sam.read("/account");
    const accountHtml = accountRes.html;
    expect(accountHtml).toContain("Notifications in this browser");
    expect(accountHtml).toContain("add Cevarr to the Home Screen first");
    expect(accountHtml).toContain(`data-vapid-key="${publicKey}"`);
    expect(accountHtml).toContain('<script src="/js/web-push.js" defer></script>');
    expect(accountHtml).not.toContain(privateKey);
    const requestsRes = await sam.read("/requests");
    expect(requestsRes.html).not.toContain("/js/web-push.js");

    const turnedOff = await app.post("/settings/notifications/web-push/remove", []);
    expect(flashOf(turnedOff)).toContain("Browser notifications are off.");
    const swAfterOff = await sam.read("/sw.js");
    expect(swAfterOff.status).toBe(404);
    const offAccountRes = await sam.read("/account");
    const offAccountHtml = offAccountRes.html;
    expect(offAccountHtml).not.toContain("Notifications in this browser");
    expect(offAccountHtml).not.toContain(publicKey);
  });
});

describe("member subscriptions, IDOR defense, and test push", () => {
  test("validates SSRF and keys, enforces ownership, rate-limits test push, and decrypts sent payload", async () => {
    const { app, sam, kim, captured, waitForPushes } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const sub = await generateTestSubscription("https://push.example.net/sam-secret-endpoint");
    const privateKey = app.settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";

    // Unsafe endpoint and bad key are refused.
    const unsafe = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://localhost./push"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(unsafe.status).toBe(400);
    expect(await unsafe.json()).toMatchObject({ ok: false });

    const badKey = await sam.post(
      "/account/push",
      [
        ["endpoint", sub.endpoint],
        ["p256dh", "not-a-key"],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(badKey.status).toBe(400);
    expect(devices.listDevicesForUser(sam.id)).toEqual([]);

    // Admin cannot save a member device.
    await app.post("/account/push", [
      ["endpoint", sub.endpoint],
      ["p256dh", sub.p256dh],
      ["auth", sub.auth],
      ["label", "Admin"],
    ]);
    expect(app.db.query("SELECT id FROM web_push_devices").all()).toEqual([]);

    // Sam subscribes via JSON (matching public/js/web-push.js); label HTML is escaped.
    const subscribed = await sam.post(
      "/account/push",
      [
        ["endpoint", sub.endpoint],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", "<script>alert(1)</script>"],
      ],
      { accept: "application/json" },
    );
    expect(subscribed.status).toBe(200);
    const [saved] = devices.listDevicesForUser(sam.id);
    expect(saved).toBeDefined();
    const accountRes = await sam.read("/account");
    const accountHtml = accountRes.html;
    expect(accountHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(accountHtml).not.toContain("<script>alert(1)</script>");
    expect(accountHtml).not.toContain(sub.endpoint);
    expect(accountHtml).not.toContain(privateKey);

    // Kim cannot remove Sam's device by id or endpoint (IDOR defense).
    const kimById = await kim.post("/account/push/remove", [["id", String(saved?.id)]], {
      accept: "application/json",
    });
    expect(kimById.status).toBe(404);
    const kimByEndpoint = await kim.post("/account/push/remove", [["endpoint", sub.endpoint]], {
      accept: "application/json",
    });
    expect(kimByEndpoint.status).toBe(404);
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(1);

    // Test push succeeds, encrypts end-to-end, marks lastUsedAt, and rate-limits repeats.
    const testFirst = await sam.post("/account/push/test", []);
    expect(flashOf(testFirst)).toContain("Test notification sent.");
    await waitForPushes(1);
    const [firstPush] = captured;
    expect(firstPush?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(await decryptJsonPush(firstPush?.body ?? new Uint8Array(0), sub)).toEqual({
      title: "Test message",
      body: "Browser notifications from Cevarr arrive here.",
      url: "/requests",
    });
    expect(devices.findDeviceById(saved?.id ?? 0)?.lastUsedAt).not.toBeNull();

    const testSecond = await sam.post("/account/push/test", []);
    expect(flashOf(testSecond)).toContain("Wait half a minute");
    expect(captured).toHaveLength(1);

    // Sam removes own device via no-JS form.
    const removed = await sam.post("/account/push/remove", [["id", String(saved?.id)]]);
    expect(flashOf(removed)).toContain("Device removed.");
    expect(devices.listDevicesForUser(sam.id)).toEqual([]);
  });

  test("rejects oversized endpoints and caps saved devices per member while allowing re-subscribe", async () => {
    const { app, sam } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const sub = await generateTestSubscription("https://push.example.net/base");

    const tooLong = await sam.post(
      "/account/push",
      [
        ["endpoint", `https://push.example.net/${"a".repeat(2050)}`],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ ok: false, error: "The push service address is too long." });

    const statuses = await Promise.all(
      Array.from({ length: MAX_DEVICES_PER_USER }, async (_, index) => {
        const response = await sam.post(
          "/account/push",
          [
            ["endpoint", `https://push.example.net/d-${String(index)}`],
            ["p256dh", sub.p256dh],
            ["auth", sub.auth],
          ],
          { accept: "application/json" },
        );
        return response.status;
      }),
    );
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(MAX_DEVICES_PER_USER);

    const overflow = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://push.example.net/d-overflow"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
      ],
      { accept: "application/json" },
    );
    expect(overflow.status).toBe(400);
    expect(await overflow.json()).toMatchObject({ ok: false });
    expect(devices.listDevicesForUser(sam.id)).toHaveLength(MAX_DEVICES_PER_USER);

    // Updating an already-saved endpoint for the same user still succeeds at the cap.
    const refresh = await sam.post(
      "/account/push",
      [
        ["endpoint", "https://push.example.net/d-0"],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", "Refreshed"],
      ],
      { accept: "application/json" },
    );
    expect(refresh.status).toBe(200);
    expect(devices.findDeviceByEndpoint("https://push.example.net/d-0")?.label).toBe("Refreshed");
  });

  test("client disable script allows HTTP 404 so browser unsubscribe still runs", async () => {
    const clientJs = await Bun.file(path.join(PUBLIC_DIR, "js/web-push.js")).text();
    expect(clientJs).toContain("allowNotFound && response.status === 404");
    expect(clientJs).toContain("await postForm(unsubscribeUrl, { endpoint }, true);");
  });
});

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

describe("member delivery for ready and refused requests", () => {
  test("delivers ready and refused notifications to Web Push (and ntfy for refusals) and removes 410 devices", async () => {
    const { app, sam, kim, captured, pushResponses, waitForPushes } = await boot();
    const receiver = startReceiver();
    receivers.push(receiver);
    app.settings.set(fieldKey("ntfy", "server"), receiver.url);
    await enableWebPush(app);

    const samSub = await generateTestSubscription("https://push.example.net/sam-device");
    const kimSub = await generateTestSubscription("https://push.example.net/kim-device");
    await sam.post("/account/notifications", [["topic", "sam-ntfy"]]);
    await sam.post("/account/push", [
      ["endpoint", samSub.endpoint],
      ["p256dh", samSub.p256dh],
      ["auth", samSub.auth],
      ["label", "Sam phone"],
    ]);
    await kim.post("/account/push", [
      ["endpoint", kimSub.endpoint],
      ["p256dh", kimSub.p256dh],
      ["auth", kimSub.auth],
      ["label", "Kim phone"],
    ]);

    // Ready notification goes only to Sam.
    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "12"],
    ]);
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.addFile(itemId, "12.mkv");
    app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await waitForPushes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe(samSub.endpoint);
    expect(await decryptJsonPush(captured[0]?.body ?? new Uint8Array(0), samSub)).toEqual({
      title: "Alien Two (1979) is ready",
      body: "You asked for it.",
      url: "/requests",
    });

    // Refused request notifies Sam on both Web Push and ntfy with reason.
    await sam.post("/requests", [
      ["library", "movies"],
      ["providerId", "13"],
    ]);
    const requestRow = app.db
      .query<{ id: number }, [string]>("SELECT id FROM requests WHERE provider_id = ?")
      .get("13");
    const refuseResponse = await app.post(`/requests/${String(requestRow?.id)}/refuse`, [
      ["reason", "Already on Blu-ray"],
    ]);
    expect(flashOf(refuseResponse)).toContain("is refused");
    await waitForPushes(2);
    expect(captured[1]?.url).toBe(samSub.endpoint);
    expect(await decryptJsonPush(captured[1]?.body ?? new Uint8Array(0), samSub)).toEqual({
      title: "Alien Three (1979) was refused",
      body: "Already on Blu-ray",
      url: "/requests",
    });
    await receiver.arrived(2);
    expect(receiver.received.map(({ body }) => body)).toContainEqual({
      topic: "sam-ntfy",
      title: "Alien Three (1979) was refused",
      message: "Already on Blu-ray",
      tags: ["raising_hand"],
    });

    // Gone (410) device is removed automatically on test push with honest feedback.
    pushResponses.push(410);
    const failedTest = await sam.post("/account/push/test", []);
    expect(flashOf(failedTest)).toContain("That browser is no longer registered and was removed.");
    expect(createWebPushDeviceRepository(app.db).listDevicesForUser(sam.id)).toEqual([]);

    // Disabled member receives nothing.
    setMemberEnabled(app.db, kim.id, false);
    await kim.post("/requests", [
      ["library", "movies"],
      ["providerId", "11"],
    ]);
    const kimItem = app.addMovie("Alien");
    setNumber(app, kimItem, "11");
    app.addFile(kimItem, "11.mkv");
    app.publish("import.finished", {
      itemId: kimItem,
      mediaFileIds: [],
      removedPaths: [],
      sourcePath: "",
      sources: [],
    });
    await Bun.sleep(40);
    expect(captured).toHaveLength(3);
  });

  test("removes only 404/410 devices on sendMemberPush and test route while keeping transient failures", async () => {
    const { app, sam } = await boot();
    await enableWebPush(app);
    const devices = createWebPushDeviceRepository(app.db);
    const [subA, subB, subC, subD] = await Promise.all([
      generateTestSubscription("https://push.example.net/healthy"),
      generateTestSubscription("https://push.example.net/gone-404"),
      generateTestSubscription("https://push.example.net/gone-410"),
      generateTestSubscription("https://push.example.net/transient-429"),
    ]);
    const register = async (label: string, sub: TestSubscription): Promise<Response> =>
      sam.post("/account/push", [
        ["endpoint", sub.endpoint],
        ["p256dh", sub.p256dh],
        ["auth", sub.auth],
        ["label", label],
      ]);
    await Promise.all([
      register("Healthy", subA),
      register("Gone404", subB),
      register("Gone410", subC),
      register("Retry429", subD),
    ]);
    const statusByUrl = new Map<string, number>([
      [subA.endpoint, 201],
      [subB.endpoint, 404],
      [subC.endpoint, 201],
      [subD.endpoint, 429],
    ]);
    const logs: string[] = [];
    const logger = createLogger({ level: "info", sink: collectingSink(logs) });
    const privateKey = app.settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";

    const firstSummary = await sendMemberPush(
      {
        db: app.db,
        settings: app.settings,
        logger,
        webPush: {
          resolveHost: PUBLIC_DNS,
          fetch: async (input) => new Response(null, { status: statusByUrl.get(requestUrl(input)) ?? 201 }),
        },
      },
      sam.id,
      { title: "Dune is ready", body: "You asked for it.", url: "/requests" },
    );
    expect(firstSummary).toEqual({
      sent: 2,
      failed: 2,
      removed: 1,
      lastReason: "Push service answered with HTTP 429.",
    });
    expect(devices.findDeviceByEndpoint(subA.endpoint)?.lastUsedAt).not.toBeNull();
    expect(devices.findDeviceByEndpoint(subB.endpoint)).toBeNull();
    expect(devices.findDeviceByEndpoint(subC.endpoint)).not.toBeNull();
    expect(devices.findDeviceByEndpoint(subD.endpoint)).not.toBeNull();
    const joinedLogs = logs.join("\n");
    expect(joinedLogs).toContain("expired browser push devices removed");
    expect(joinedLogs).not.toContain(subB.endpoint);
    expect(joinedLogs).not.toContain(privateKey);

    const transientResults = await Promise.all(
      [408, 429, 503, 400, 302].map(async (status) =>
        sendMemberPush(
          {
            db: app.db,
            settings: app.settings,
            logger,
            webPush: {
              resolveHost: PUBLIC_DNS,
              fetch: async () => new Response(null, { status }),
            },
          },
          sam.id,
          { title: "Still here", body: "Transient", url: "/requests" },
        ),
      ),
    );
    expect(transientResults.every((res) => res.removed === 0)).toBe(true);
    expect(devices.findDeviceByEndpoint(subD.endpoint)).not.toBeNull();

    const netFailure = await sendMemberPush(
      {
        db: app.db,
        settings: app.settings,
        logger,
        webPush: {
          resolveHost: PUBLIC_DNS,
          fetch: async () => {
            throw new Error(`boom ${subD.endpoint}`);
          },
        },
      },
      sam.id,
      { title: "Still here", body: "Network", url: "/requests" },
    );
    expect(netFailure.removed).toBe(0);
    expect(devices.findDeviceByEndpoint(subD.endpoint)).not.toBeNull();

    // Mixed test route: 1 sent + 1 removed (404) + 1 transient failed (503).
    const subF = await generateTestSubscription("https://push.example.net/route-404");
    const routeApp = await bootLibraryApp({
      metadata: tmdb(),
      publicDir: PUBLIC_DIR,
      webPush: {
        resolveHost: PUBLIC_DNS,
        fetch: async (input) => {
          const url = requestUrl(input);
          if (url === subF.endpoint) {
            return new Response(null, { status: 404 });
          }
          if (url === subD.endpoint) {
            return new Response(null, { status: 503 });
          }
          return new Response(null, { status: 201 });
        },
      },
    });
    apps.push(routeApp);
    const routeAuth = createAuthService();
    await routeAuth.createAdmin(routeApp.db, "admin", "correct-horse");
    await addMember(routeApp.db, "sam", "first-secret");
    const [routeMember] = listMembers(routeApp.db);
    if (routeMember === undefined) {
      throw new Error("missing member");
    }
    const routeHeaders = { cookie: `cevarr_session=${routeAuth.createSession(routeApp.db, routeMember.id).sessionId}` };
    await enableWebPush(routeApp);
    const registerRoute = async (label: string, sub: TestSubscription): Promise<Response> =>
      routeApp.post(
        "/account/push",
        [
          ["endpoint", sub.endpoint],
          ["p256dh", sub.p256dh],
          ["auth", sub.auth],
          ["label", label],
        ],
        routeHeaders,
      );
    await Promise.all([
      registerRoute("Healthy", subA),
      registerRoute("Gone404", subF),
      registerRoute("Retry503", subD),
    ]);
    const routeTest = await routeApp.post("/account/push/test", [], routeHeaders);
    expect(flashOf(routeTest)).toContain("Test sent to 1 browser. 1 expired browser was removed. 1 failed.");
    const routeDevices = createWebPushDeviceRepository(routeApp.db);
    expect(routeDevices.findDeviceByEndpoint(subA.endpoint)).not.toBeNull();
    expect(routeDevices.findDeviceByEndpoint(subF.endpoint)).toBeNull();
    expect(routeDevices.findDeviceByEndpoint(subD.endpoint)).not.toBeNull();
  });

  test("removes 404 device on import.finished ready event and 410 device on refused request", async () => {
    const [goneOnReady, goneOnRefuse, healthy] = await Promise.all([
      generateTestSubscription("https://push.example.net/gone-ready"),
      generateTestSubscription("https://push.example.net/gone-refuse"),
      generateTestSubscription("https://push.example.net/stay-healthy"),
    ]);
    const seen: string[] = [];
    const customApp = await bootLibraryApp({
      metadata: tmdb(),
      publicDir: PUBLIC_DIR,
      webPush: {
        resolveHost: PUBLIC_DNS,
        fetch: async (input) => {
          const url = requestUrl(input);
          seen.push(url);
          if (url === goneOnReady.endpoint) {
            return new Response(null, { status: 404 });
          }
          if (url === goneOnRefuse.endpoint) {
            return new Response(null, { status: 410 });
          }
          return new Response(null, { status: 201 });
        },
      },
    });
    apps.push(customApp);
    const customAuth = createAuthService();
    await customAuth.createAdmin(customApp.db, "admin", "correct-horse");
    await addMember(customApp.db, "sam", "first-secret");
    const [sam] = listMembers(customApp.db);
    if (sam === undefined) {
      throw new Error("missing member");
    }
    const samHeaders = { cookie: `cevarr_session=${customAuth.createSession(customApp.db, sam.id).sessionId}` };
    await enableWebPush(customApp);
    const devices = createWebPushDeviceRepository(customApp.db);
    const registerCustom = async (label: string, sub: TestSubscription): Promise<Response> =>
      customApp.post(
        "/account/push",
        [
          ["endpoint", sub.endpoint],
          ["p256dh", sub.p256dh],
          ["auth", sub.auth],
          ["label", label],
        ],
        samHeaders,
      );
    await Promise.all([registerCustom("Healthy", healthy), registerCustom("GoneReady", goneOnReady)]);

    await customApp.post(
      "/requests",
      [
        ["library", "movies"],
        ["providerId", "12"],
      ],
      samHeaders,
    );
    const itemId = customApp.addMovie("Alien Two");
    setNumber(customApp, itemId, "12");
    customApp.addFile(itemId, "12.mkv");
    customApp.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
    await waitForLength(seen, 2);
    await Bun.sleep(20);
    expect(devices.findDeviceByEndpoint(goneOnReady.endpoint)).toBeNull();
    expect(devices.findDeviceByEndpoint(healthy.endpoint)?.lastUsedAt).not.toBeNull();

    await customApp.post(
      "/account/push",
      [
        ["endpoint", goneOnRefuse.endpoint],
        ["p256dh", goneOnRefuse.p256dh],
        ["auth", goneOnRefuse.auth],
        ["label", "GoneRefuse"],
      ],
      samHeaders,
    );
    await customApp.post(
      "/requests",
      [
        ["library", "movies"],
        ["providerId", "13"],
      ],
      samHeaders,
    );
    const requestRow = customApp.db
      .query<{ id: number }, [string]>("SELECT id FROM requests WHERE provider_id = ?")
      .get("13");
    await customApp.post(`/requests/${String(requestRow?.id)}/refuse`, [["reason", "Already owned"]]);
    await waitForLength(seen, 4);
    await Bun.sleep(20);
    expect(devices.findDeviceByEndpoint(goneOnRefuse.endpoint)).toBeNull();
    expect(devices.findDeviceByEndpoint(healthy.endpoint)).not.toBeNull();
  });

  test("keeps non-gone failure reason when a gone 410 follows a 503 in the same batch", async () => {
    const [retry503, gone410] = await Promise.all([
      generateTestSubscription("https://push.example.net/first-503"),
      generateTestSubscription("https://push.example.net/second-410"),
    ]);
    const mixedApp = await bootLibraryApp({
      metadata: tmdb(),
      publicDir: PUBLIC_DIR,
      webPush: {
        resolveHost: PUBLIC_DNS,
        fetch: async (input) => new Response(null, { status: requestUrl(input) === retry503.endpoint ? 503 : 410 }),
      },
    });
    apps.push(mixedApp);
    const mixedAuth = createAuthService();
    await mixedAuth.createAdmin(mixedApp.db, "admin", "correct-horse");
    await addMember(mixedApp.db, "sam", "first-secret");
    const [sam] = listMembers(mixedApp.db);
    if (sam === undefined) {
      throw new Error("missing member");
    }
    const samHeaders = { cookie: `cevarr_session=${mixedAuth.createSession(mixedApp.db, sam.id).sessionId}` };
    await enableWebPush(mixedApp);
    const devices = createWebPushDeviceRepository(mixedApp.db);
    await mixedApp.post(
      "/account/push",
      [
        ["endpoint", retry503.endpoint],
        ["p256dh", retry503.p256dh],
        ["auth", retry503.auth],
        ["label", "First503"],
      ],
      samHeaders,
    );
    await mixedApp.post(
      "/account/push",
      [
        ["endpoint", gone410.endpoint],
        ["p256dh", gone410.p256dh],
        ["auth", gone410.auth],
        ["label", "Second410"],
      ],
      samHeaders,
    );

    const flash = flashOf(await mixedApp.post("/account/push/test", [], samHeaders));
    expect(flash).toContain("Not sent. 1 expired browser was removed. Push service answered with HTTP 503.");
    expect(devices.findDeviceByEndpoint(retry503.endpoint)).not.toBeNull();
    expect(devices.findDeviceByEndpoint(gone410.endpoint)).toBeNull();
  });
});
