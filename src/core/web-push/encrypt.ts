import { concatBytes, fromBase64Url, toBytes, uint32be } from "./base64";
import { p256PublicJwk, UNCOMPRESSED_P256_BYTES } from "./keys";

/** RFC 8291 (`aes128gcm`) message encryption for Web Push using Web Crypto. */

export const RECORD_SIZE = 4096;
/** Leaves room for the 86-byte aes128gcm header, 1-byte delimiter, and 16-byte tag inside 4096 bytes. */
export const SAFE_PAYLOAD_BYTES = 3900;
const SALT_BYTES = 16;
const AUTH_SECRET_BYTES = 16;
const CEK_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DELIMITER_FINAL = 0x02;
const MAX_PAYLOAD_BYTES = RECORD_SIZE - 1 - TAG_BYTES;

const encoder = new TextEncoder();
const WEBPUSH_INFO_PREFIX = encoder.encode("WebPush: info\0");
const CEK_INFO = encoder.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = encoder.encode("Content-Encoding: nonce\0");

export interface WebPushSubscriptionKeys {
  readonly p256dh: string;
  readonly auth: string;
}

export interface EphemeralParams {
  /** Base64url-encoded 65-byte uncompressed application server ephemeral public key. */
  readonly publicKey: string;
  /** Base64url-encoded 32-byte application server ephemeral private scalar. */
  readonly privateKey: string;
  /** 16-byte salt. */
  readonly salt: Uint8Array;
}

export interface WebPushKeyMaterial {
  readonly ecdhSecret: Uint8Array<ArrayBuffer>;
  readonly prkKey: Uint8Array<ArrayBuffer>;
  readonly keyInfo: Uint8Array<ArrayBuffer>;
  readonly ikm: Uint8Array<ArrayBuffer>;
  readonly prk: Uint8Array<ArrayBuffer>;
  readonly cek: Uint8Array<ArrayBuffer>;
  readonly nonce: Uint8Array<ArrayBuffer>;
}

export interface EncryptedWebPush {
  readonly contentEncoding: "aes128gcm";
  readonly header: Uint8Array<ArrayBuffer>;
  readonly ciphertext: Uint8Array<ArrayBuffer>;
  readonly body: Uint8Array<ArrayBuffer>;
}

async function hmacSha256(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBytes(await crypto.subtle.sign("HMAC", key, data));
}

/** Single-block HKDF-Expand (all RFC 8291 outputs are <= 32 bytes). */
async function hkdfExpand(
  prk: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const block = await hmacSha256(prk, concatBytes(info, Uint8Array.of(1)));
  return toBytes(block.subarray(0, length));
}

async function resolveEphemeral(ephemeral?: EphemeralParams): Promise<{
  readonly privateKey: CryptoKey;
  readonly publicBytes: Uint8Array<ArrayBuffer>;
  readonly salt: Uint8Array<ArrayBuffer>;
}> {
  if (ephemeral === undefined) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const publicBytes = toBytes(await crypto.subtle.exportKey("raw", pair.publicKey));
    const salt = new Uint8Array(SALT_BYTES);
    crypto.getRandomValues(salt);
    return { privateKey: pair.privateKey, publicBytes, salt };
  }
  const publicBytes = fromBase64Url(ephemeral.publicKey);
  if (ephemeral.salt.byteLength !== SALT_BYTES) {
    throw new Error("Salt must be 16 bytes.");
  }
  const jwk = { ...p256PublicJwk(publicBytes), d: ephemeral.privateKey, ext: false };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  return { privateKey, publicBytes, salt: toBytes(ephemeral.salt) };
}

/** Derives RFC 8291 intermediate secrets, CEK, and nonce for the given keys and salt. */
export async function deriveWebPushKeys(input: {
  readonly subscription: WebPushSubscriptionKeys;
  readonly asPrivateKey: CryptoKey;
  readonly asPublicBytes: Uint8Array<ArrayBuffer>;
  readonly salt: Uint8Array<ArrayBuffer>;
}): Promise<WebPushKeyMaterial> {
  const uaPublic = fromBase64Url(input.subscription.p256dh);
  const authSecret = fromBase64Url(input.subscription.auth);
  if (uaPublic.byteLength !== UNCOMPRESSED_P256_BYTES || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscription public key.");
  }
  if (authSecret.byteLength !== AUTH_SECRET_BYTES) {
    throw new Error("Invalid subscription auth secret.");
  }
  const peerKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = toBytes(
    await crypto.subtle.deriveBits({ name: "ECDH", public: peerKey }, input.asPrivateKey, 256),
  );
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPublic, input.asPublicBytes);
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);
  const prk = await hmacSha256(input.salt, ikm);
  const cek = await hkdfExpand(prk, CEK_INFO, CEK_BYTES);
  const nonce = await hkdfExpand(prk, NONCE_INFO, NONCE_BYTES);
  return { ecdhSecret, prkKey, keyInfo, ikm, prk, cek, nonce };
}

/** Encrypts a Web Push payload using RFC 8291 `aes128gcm` content coding. */
export async function encryptWebPush(input: {
  readonly payload: Uint8Array;
  readonly subscription: WebPushSubscriptionKeys;
  readonly ephemeral?: EphemeralParams;
}): Promise<EncryptedWebPush> {
  if (input.payload.byteLength > MAX_PAYLOAD_BYTES) {
    throw new Error("Push payload exceeds the maximum size of 4079 bytes.");
  }
  const { privateKey, publicBytes, salt } = await resolveEphemeral(input.ephemeral);
  const { cek, nonce } = await deriveWebPushKeys({
    subscription: input.subscription,
    asPrivateKey: privateKey,
    asPublicBytes: publicBytes,
    salt,
  });
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const padded = concatBytes(input.payload, Uint8Array.of(DELIMITER_FINAL));
  const ciphertext = toBytes(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, padded),
  );
  const header = concatBytes(salt, uint32be(RECORD_SIZE), Uint8Array.of(publicBytes.byteLength), publicBytes);
  return {
    contentEncoding: "aes128gcm",
    header,
    ciphertext,
    body: concatBytes(header, ciphertext),
  };
}
