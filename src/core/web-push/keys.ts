import type { SettingDefinition, SettingsService } from "../settings";
import { fromBase64Url, toBase64Url, toBytes } from "./base64";

/** Setting keys for Web Push configuration and the server's P-256 VAPID key pair. */
export const WEB_PUSH_ENABLED = "webPush.enabled";
export const WEB_PUSH_SUBJECT = "webPush.subject";
export const WEB_PUSH_PUBLIC_KEY = "webPush.publicKey";
export const WEB_PUSH_PRIVATE_KEY = "webPush.privateKey";

export const WEB_PUSH_SETTINGS: readonly SettingDefinition[] = [
  { key: WEB_PUSH_ENABLED, default: "false" },
  { key: WEB_PUSH_SUBJECT, default: "" },
  { key: WEB_PUSH_PUBLIC_KEY, default: "" },
  { key: WEB_PUSH_PRIVATE_KEY, default: "", secret: true },
];

const MAILTO_SUBJECT = /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Validates a VAPID contact URI (`mailto:` address or credential-free `https://` URL). */
export function parseVapidSubject(typed: string): string | null {
  const value = typed.trim();
  if (value === "" || /\s/u.test(value)) {
    return null;
  }
  if (MAILTO_SUBJECT.test(value)) {
    return value;
  }
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "") {
    return null;
  }
  return value;
}

/** True only when the admin enabled Web Push and saved a valid VAPID contact address. */
export function isWebPushEnabled(settings: SettingsService): boolean {
  return settings.get(WEB_PUSH_ENABLED) === "true" && parseVapidSubject(settings.get(WEB_PUSH_SUBJECT) ?? "") !== null;
}

export const UNCOMPRESSED_P256_BYTES = 65;
const SCALAR_P256_BYTES = 32;

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (0x04 || x || y). */
  readonly publicKey: string;
  /** Base64url-encoded 32-byte P-256 private scalar (d). Stored secret; never log or render. */
  readonly privateKey: string;
}

export interface P256PublicJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
}

export function p256PublicJwk(publicKeyBytes: Uint8Array): P256PublicJwk {
  if (publicKeyBytes.byteLength !== UNCOMPRESSED_P256_BYTES || publicKeyBytes[0] !== 0x04) {
    throw new Error("Invalid P-256 public key.");
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(publicKeyBytes.subarray(1, 33)),
    y: toBase64Url(publicKeyBytes.subarray(33, 65)),
  };
}

/** Generates a new P-256 VAPID key pair using Web Crypto. */
export async function generateVapidKeys(): Promise<VapidKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicBytes = toBytes(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.d !== "string" || jwk.d === "") {
    throw new Error("Generated VAPID key pair is incomplete.");
  }
  return { publicKey: toBase64Url(publicBytes), privateKey: jwk.d };
}

/** Imports a VAPID private key for ES256 signing without exposing secret material in errors. */
export async function importVapidPrivateKey(keys: VapidKeyPair): Promise<CryptoKey> {
  try {
    const publicBytes = fromBase64Url(keys.publicKey);
    const privateBytes = fromBase64Url(keys.privateKey);
    if (privateBytes.byteLength !== SCALAR_P256_BYTES) {
      throw new Error("Invalid scalar length.");
    }
    const jwk = { ...p256PublicJwk(publicBytes), d: keys.privateKey, ext: false };
    return await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  } catch {
    throw new Error("Invalid VAPID key pair.");
  }
}

const pendingKeys = new WeakMap<SettingsService, Promise<VapidKeyPair>>();

async function createAndStoreVapidKeys(settings: SettingsService): Promise<VapidKeyPair> {
  const publicKey = settings.get(WEB_PUSH_PUBLIC_KEY) ?? "";
  const privateKey = settings.getSecret(WEB_PUSH_PRIVATE_KEY) ?? "";
  if (publicKey !== "" && privateKey !== "") {
    const existing = { publicKey, privateKey };
    await importVapidPrivateKey(existing);
    return existing;
  }
  const created = await generateVapidKeys();
  settings.set(WEB_PUSH_PUBLIC_KEY, created.publicKey);
  settings.set(WEB_PUSH_PRIVATE_KEY, created.privateKey);
  return created;
}

/** Returns the stored VAPID key pair, generating and persisting one if missing. */
export async function loadOrCreateVapidKeys(settings: SettingsService): Promise<VapidKeyPair> {
  const pending = pendingKeys.get(settings);
  if (pending !== undefined) {
    const existing = await pending;
    return existing;
  }
  const created = createAndStoreVapidKeys(settings);
  pendingKeys.set(settings, created);
  try {
    const result = await created;
    return result;
  } finally {
    pendingKeys.delete(settings);
  }
}
