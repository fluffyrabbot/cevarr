/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import type { Session } from "../../core/auth/auth";
import { requestSession } from "../../core/auth/request-session";
import { readCoreSettings } from "../../core/core-settings";
import { redirectTo } from "../../core/errors";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import {
  isWebPushEnabled,
  loadOrCreateVapidKeys,
  parseVapidSubject,
  WEB_PUSH_ENABLED,
  WEB_PUSH_PUBLIC_KEY,
  WEB_PUSH_SUBJECT,
} from "../../core/web-push/keys";
import { createWebPushDeviceRepository } from "../../core/web-push/repository";
import { MAX_DEVICES_PER_USER, parseSubscriptionInput, sendMemberPush } from "../../core/web-push/service";
import type { WebPushSendSummary, WebPushTransportOptions } from "../../core/web-push/service";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { browserNotificationsCard } from "./member-notification-card";
import { TEST_EVERY_MS } from "./member-notification-routes";
import { formValue } from "./responses";

export interface WebPushRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly publicDir?: string;
  readonly webPush?: WebPushTransportOptions;
}

const notFound = (): Response => new Response("Not Found", { status: 404 });

function backToAccount(type: FlashType, message: string): Response {
  return redirectWithFlash("/account", { type, message });
}

function backToSettings(type: FlashType, message: string): Response {
  return redirectWithFlash("/settings?section=notifications", { type, message });
}

function wantsJson(request: Request): boolean {
  return request.headers.get("accept")?.includes("application/json") ?? false;
}

function reply(
  request: Request,
  result: { readonly ok: boolean; readonly message: string; readonly status?: number },
): Response {
  if (wantsJson(request)) {
    return Response.json(result.ok ? { ok: true, message: result.message } : { ok: false, error: result.message }, {
      status: result.status ?? (result.ok ? 200 : 400),
    });
  }
  return backToAccount(result.ok ? "success" : "error", result.message);
}

/** Renders the member browser push card when enabled; empty string when off. */
export function browserNotifications(deps: Pick<WebPushRoutesDeps, "db" | "settings">, userId: string): string {
  if (!isWebPushEnabled(deps.settings)) {
    return "";
  }
  const vapidPublicKey = deps.settings.get(WEB_PUSH_PUBLIC_KEY) ?? "";
  if (vapidPublicKey === "") {
    return "";
  }
  const devices = createWebPushDeviceRepository(deps.db).listDevicesForUser(userId);
  return browserNotificationsCard({
    vapidPublicKey,
    devices,
    timezone: readCoreSettings(deps.settings).timezone,
  });
}

async function saveAdminSetting(deps: WebPushRoutesDeps, request: Request): Promise<Response> {
  const { settings, logger } = deps;
  const form = await request.formData();
  const enabled = formValue(form, "enabled") !== null;
  const rawSubject = formValue(form, "subject")?.trim() ?? "";
  const subject = rawSubject === "" ? "" : parseVapidSubject(rawSubject);
  if (enabled && (rawSubject === "" || subject === null)) {
    return backToSettings("error", "Not saved. Enter a mailto: email address or an https:// contact address.");
  }
  if (!enabled && rawSubject !== "" && subject === null) {
    return backToSettings("error", "Not saved. Contact address must start with mailto: or https://.");
  }
  if (enabled) {
    try {
      await loadOrCreateVapidKeys(settings);
    } catch {
      logger.error("could not create VAPID keys", {});
      return backToSettings("error", "Could not set up browser notifications. Check the server logs.");
    }
  }
  settings.set(WEB_PUSH_SUBJECT, subject ?? "");
  settings.set(WEB_PUSH_ENABLED, enabled ? "true" : "false");
  logger.info("web push setting saved", { enabled });
  return enabled
    ? backToSettings("success", "Browser notifications are on. Members can enable them under Account.")
    : backToSettings("success", "Browser notifications are off.");
}

function removeAdminSetting({ settings, logger }: WebPushRoutesDeps): Response {
  settings.set(WEB_PUSH_ENABLED, "false");
  settings.set(WEB_PUSH_SUBJECT, "");
  logger.info("web push turned off", {});
  return backToSettings("success", "Browser notifications are off.");
}

async function serveServiceWorker(deps: WebPushRoutesDeps): Promise<Response> {
  if (!isWebPushEnabled(deps.settings) || deps.publicDir === undefined) {
    return notFound();
  }
  const file = Bun.file(path.join(deps.publicDir, "sw.js"));
  if (!(await file.exists())) {
    return notFound();
  }
  return new Response(file, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function subscribeDevice(deps: WebPushRoutesDeps, session: Session, request: Request): Promise<Response> {
  const form = await request.formData();
  const parsed = await parseSubscriptionInput(
    {
      endpoint: formValue(form, "endpoint") ?? "",
      p256dh: formValue(form, "p256dh") ?? "",
      auth: formValue(form, "auth") ?? "",
      label: formValue(form, "label") ?? "",
    },
    deps.webPush,
  );
  if (!parsed.ok) {
    return reply(request, { ok: false, message: parsed.reason, status: 400 });
  }
  const devices = createWebPushDeviceRepository(deps.db);
  const existing = devices.findDeviceByEndpoint(parsed.subscription.endpoint);
  if (
    existing?.userId !== session.userId &&
    devices.listDevicesForUser(session.userId).length >= MAX_DEVICES_PER_USER
  ) {
    return reply(request, {
      ok: false,
      message: "Too many saved browsers. Remove one before adding another.",
      status: 400,
    });
  }
  devices.upsertDevice({
    userId: session.userId,
    ...parsed.subscription,
  });
  deps.logger.info("member browser push enabled", {});
  return reply(request, { ok: true, message: "Notifications are on for this browser." });
}

async function removeDevice(deps: WebPushRoutesDeps, session: Session, request: Request): Promise<Response> {
  const form = await request.formData();
  const devices = createWebPushDeviceRepository(deps.db);
  const rawId = formValue(form, "id")?.trim() ?? "";
  const rawEndpoint = formValue(form, "endpoint")?.trim() ?? "";
  let device = null;
  if (rawId !== "") {
    const id = Number(rawId);
    device = Number.isInteger(id) && id > 0 ? devices.findDeviceById(id) : null;
  } else if (rawEndpoint !== "") {
    device = devices.findDeviceByEndpoint(rawEndpoint);
  }
  if (device?.userId !== session.userId) {
    return reply(request, { ok: false, message: "That device was not found.", status: 404 });
  }
  devices.deleteDevice(device.id);
  deps.logger.info("member browser push removed", {});
  return reply(request, { ok: true, message: "Device removed." });
}

function removedPhrase(removed: number): string {
  return removed === 1 ? "1 expired browser was removed." : `${String(removed)} expired browsers were removed.`;
}

function testOutcomeFlash(result: WebPushSendSummary): { readonly type: FlashType; readonly message: string } {
  const otherFailed = result.failed - result.removed;
  if (result.sent > 0 && result.failed === 0) {
    return { type: "success", message: "Test notification sent." };
  }
  if (result.sent > 0) {
    const parts = [`Test sent to ${String(result.sent)} ${result.sent === 1 ? "browser" : "browsers"}.`];
    if (result.removed > 0) {
      parts.push(removedPhrase(result.removed));
    }
    if (otherFailed > 0) {
      parts.push(`${String(otherFailed)} failed.`);
    }
    return { type: "info", message: parts.join(" ") };
  }
  if (result.removed > 0 && otherFailed === 0) {
    return {
      type: "info",
      message:
        result.removed === 1 ? "That browser is no longer registered and was removed." : removedPhrase(result.removed),
    };
  }
  const detail = result.removed > 0 ? `${removedPhrase(result.removed)} ` : "";
  return { type: "error", message: `Not sent. ${detail}${result.lastReason ?? "Check this browser and try again."}` };
}

async function sendTest(deps: WebPushRoutesDeps, session: Session, lastTests: Map<string, number>): Promise<Response> {
  const { userId } = session;
  if (createWebPushDeviceRepository(deps.db).listDevicesForUser(userId).length === 0) {
    return backToAccount("error", "Enable notifications in a browser first.");
  }
  if (Date.now() - (lastTests.get(userId) ?? 0) < TEST_EVERY_MS) {
    return backToAccount("error", "A test was sent just now. Wait half a minute for the next one.");
  }
  lastTests.set(userId, Date.now());
  const result = await sendMemberPush(deps, userId, {
    title: "Test message",
    body: "Browser notifications from Cevarr arrive here.",
    url: "/requests",
  });
  const outcome = testOutcomeFlash(result);
  return backToAccount(outcome.type, outcome.message);
}

export function withWebPushRoutes(app: AnyElysia, deps: WebPushRoutesDeps): AnyElysia {
  const lastTests = new Map<string, number>();

  function activeMember(request: Request): Session | Response {
    if (!isWebPushEnabled(deps.settings)) {
      return notFound();
    }
    const session = requestSession(deps.db, request);
    return session?.role === "member" ? session : redirectTo("/account");
  }

  return (app as Elysia)
    .get("/sw.js", async (): Promise<Response> => {
      const response = await serveServiceWorker(deps);
      return response;
    })
    .post("/settings/notifications/web-push", async ({ request }): Promise<Response> => {
      const response = await saveAdminSetting(deps, request);
      return response;
    })
    .post("/settings/notifications/web-push/remove", (): Response => removeAdminSetting(deps))
    .post("/account/push", async ({ request }): Promise<Response> => {
      const session = activeMember(request);
      if (session instanceof Response) {
        return session;
      }
      const response = await subscribeDevice(deps, session, request);
      return response;
    })
    .post("/account/push/remove", async ({ request }): Promise<Response> => {
      const session = activeMember(request);
      if (session instanceof Response) {
        return session;
      }
      const response = await removeDevice(deps, session, request);
      return response;
    })
    .post("/account/push/test", async ({ request }): Promise<Response> => {
      const session = activeMember(request);
      if (session instanceof Response) {
        return session;
      }
      const response = await sendTest(deps, session, lastTests);
      return response;
    });
}
