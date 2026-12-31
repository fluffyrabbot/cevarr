import type { Database } from "bun:sqlite";
import { assertSafeUrl, UnsafeUrlError } from "../http/safe-url";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { createTaskQueue } from "../task-queue";
import type { TaskQueue } from "../task-queue";
import { fromBase64Url } from "./base64";
import { SAFE_PAYLOAD_BYTES } from "./encrypt";
import {
  isWebPushEnabled,
  loadOrCreateVapidKeys,
  parseVapidSubject,
  UNCOMPRESSED_P256_BYTES,
  WEB_PUSH_SUBJECT,
} from "./keys";
import { createWebPushDeviceRepository } from "./repository";
import { sendWebPush } from "./send";
import type { SendWebPushInput } from "./send";

/** High-level Web Push subscription validation and member notification delivery. */

const AUTH_SECRET_BYTES = 16;
const MAX_LABEL_LENGTH = 64;
const MAX_ENDPOINT_LENGTH = 2048;
export const MAX_DEVICES_PER_USER = 20;
const DEFAULT_PUSH_URL = "/requests";
const encoder = new TextEncoder();
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const pushQueues = new WeakMap<Database, TaskQueue>();

export interface WebPushPayload {
  readonly title: string;
  readonly body: string;
  readonly url?: string;
}

export interface WebPushTransportOptions {
  readonly fetch?: SendWebPushInput["fetch"];
  readonly resolveHost?: SendWebPushInput["resolveHost"];
  readonly allowLoopback?: boolean | undefined;
}

export interface WebPushDeliveryDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly webPush?: WebPushTransportOptions | undefined;
}

export interface WebPushSendSummary {
  readonly sent: number;
  readonly failed: number;
  readonly removed: number;
  readonly lastReason: string | null;
}

export interface ValidatedSubscription {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
}

function safeRelativeUrl(value: string | undefined): string {
  return value !== undefined && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")
    ? value
    : DEFAULT_PUSH_URL;
}

function splitGraphemes(text: string): readonly string[] {
  return [...graphemes.segment(text)].map(({ segment }) => segment);
}

function truncateGraphemes(parts: readonly string[], maxChars: number): string {
  if (parts.length <= maxChars) {
    return parts.join("");
  }
  return maxChars <= 1 ? "…" : `${parts.slice(0, maxChars - 1).join("")}…`;
}

function stripControlChars(text: string): string {
  let out = "";
  for (const part of splitGraphemes(text)) {
    const code = part.codePointAt(0) ?? 0;
    out += part.length === 1 && (code < 32 || code === 127) ? " " : part;
  }
  return out;
}

/** Encodes a push notification JSON object guaranteed to fit inside `SAFE_PAYLOAD_BYTES`. */
export function encodePushPayload(payload: WebPushPayload): Uint8Array<ArrayBuffer> {
  const url = safeRelativeUrl(payload.url);
  let { title, body } = payload;
  const encode = (): Uint8Array<ArrayBuffer> => encoder.encode(JSON.stringify({ title, body, url }));

  let bytes = encode();
  if (bytes.byteLength <= SAFE_PAYLOAD_BYTES) {
    return bytes;
  }
  const bodyParts = splitGraphemes(body);
  if (bodyParts.length > 0) {
    let low = 0;
    let high = bodyParts.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      body = truncateGraphemes(bodyParts, mid);
      if (encode().byteLength <= SAFE_PAYLOAD_BYTES) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    body = low === 0 ? "" : truncateGraphemes(bodyParts, low);
    bytes = encode();
    if (bytes.byteLength <= SAFE_PAYLOAD_BYTES) {
      return bytes;
    }
  }
  const titleParts = splitGraphemes(title);
  let low = 0;
  let high = titleParts.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    title = truncateGraphemes(titleParts, mid);
    if (encode().byteLength <= SAFE_PAYLOAD_BYTES) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  title = low === 0 ? "" : truncateGraphemes(titleParts, low);
  return encode();
}

export function cleanDeviceLabel(raw: string | undefined): string {
  const cleaned = stripControlChars(raw ?? "").trim();
  const parts = splitGraphemes(cleaned);
  if (parts.length === 0) {
    return "Browser";
  }
  return parts.length > MAX_LABEL_LENGTH ? parts.slice(0, MAX_LABEL_LENGTH).join("").trim() : cleaned;
}

function isValidP256dh(value: string): boolean {
  try {
    const bytes = fromBase64Url(value);
    return bytes.byteLength === UNCOMPRESSED_P256_BYTES && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

function isValidAuth(value: string): boolean {
  try {
    return fromBase64Url(value).byteLength === AUTH_SECRET_BYTES;
  } catch {
    return false;
  }
}

/** Validates a browser PushSubscription against SSRF, HTTPS, and RFC 8291 key rules. */
export async function parseSubscriptionInput(
  input: {
    readonly endpoint: string;
    readonly p256dh: string;
    readonly auth: string;
    readonly label?: string;
  },
  transport?: WebPushTransportOptions,
): Promise<
  { readonly ok: true; readonly subscription: ValidatedSubscription } | { readonly ok: false; readonly reason: string }
> {
  const endpoint = input.endpoint.trim();
  const p256dh = input.p256dh.trim();
  const auth = input.auth.trim();
  if (endpoint === "" || p256dh === "" || auth === "") {
    return { ok: false, reason: "Subscription details are missing. Enable notifications from this browser." };
  }
  if (endpoint.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, reason: "The push service address is too long." };
  }
  const url = URL.parse(endpoint);
  if (url === null) {
    return { ok: false, reason: "The push service address is not valid." };
  }
  try {
    await assertSafeUrl(url, { resolveHost: transport?.resolveHost, allowLoopback: transport?.allowLoopback });
  } catch (error) {
    const isResolve = error instanceof UnsafeUrlError && error.kind === "resolve";
    return {
      ok: false,
      reason: isResolve
        ? "The push service host could not be resolved."
        : "The push service must use HTTPS on a public address.",
    };
  }
  if (!isValidP256dh(p256dh) || !isValidAuth(auth)) {
    return { ok: false, reason: "The browser push keys are not valid." };
  }
  return {
    ok: true,
    subscription: { endpoint: url.href, p256dh, auth, label: cleanDeviceLabel(input.label) },
  };
}

/** True only for non-disabled member accounts. */
function isActiveMember(db: Readonly<Database>, userId: string): boolean {
  const row = db
    .query<{ ok: number }, [string]>(
      "SELECT 1 AS ok FROM users WHERE id = ? AND role = 'member' AND disabled_at IS NULL LIMIT 1",
    )
    .get(userId);
  return row !== null;
}

/** Sends a browser push notification to every saved device of an active member. Never throws. */
export async function sendMemberPush(
  deps: WebPushDeliveryDeps,
  userId: string,
  payload: WebPushPayload,
): Promise<WebPushSendSummary> {
  const { db, settings, logger, webPush } = deps;
  if (!isWebPushEnabled(settings) || !isActiveMember(db, userId)) {
    return { sent: 0, failed: 0, removed: 0, lastReason: null };
  }
  const devices = createWebPushDeviceRepository(db);
  const subscriptions = devices.listDevicesForUser(userId);
  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0, removed: 0, lastReason: null };
  }
  const subject = parseVapidSubject(settings.get(WEB_PUSH_SUBJECT) ?? "");
  if (subject === null) {
    return { sent: 0, failed: 0, removed: 0, lastReason: null };
  }
  try {
    const keys = await loadOrCreateVapidKeys(settings);
    const body = encodePushPayload(payload);
    const results = await Promise.all(
      subscriptions.map(async (device) => {
        const result = await sendWebPush({
          subscription: device,
          payload: body,
          keys,
          subject,
          fetch: webPush?.fetch,
          resolveHost: webPush?.resolveHost,
          allowLoopback: webPush?.allowLoopback,
        });
        if (result.ok) {
          devices.markDeviceUsed(device.id);
        } else if (result.gone) {
          devices.deleteDevice(device.id);
        }
        return result;
      }),
    );
    let sent = 0;
    let failed = 0;
    let removed = 0;
    let lastReason: string | null = null;
    for (const result of results) {
      if (result.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (result.gone) {
          removed += 1;
          lastReason ??= result.reason;
        } else {
          lastReason = result.reason;
        }
      }
    }
    if (removed > 0) {
      logger.info("expired browser push devices removed", { removed });
    }
    if (failed > removed && lastReason !== null) {
      logger.warn("browser push not sent", { failed: failed - removed, reason: lastReason });
    }
    return { sent, failed, removed, lastReason };
  } catch {
    logger.error("sending a browser push failed", {});
    return {
      sent: 0,
      failed: subscriptions.length,
      removed: 0,
      lastReason: "Could not send browser notifications right now.",
    };
  }
}

/** Queues a fire-and-forget push notification on the database task queue; never blocks or throws. */
export function notifyMemberPush(deps: WebPushDeliveryDeps, userId: string, payload: WebPushPayload): void {
  const queue = pushQueues.get(deps.db) ?? createTaskQueue();
  pushQueues.set(deps.db, queue);
  queue.add(async () => {
    try {
      await sendMemberPush(deps, userId, payload);
    } catch {
      deps.logger.error("sending a browser push failed", {});
    }
  });
}
