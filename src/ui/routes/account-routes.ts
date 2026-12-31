/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import { changePassword, endSessions } from "../../core/auth/account";
import type { Session } from "../../core/auth/auth";
import { clientAddress } from "../../core/auth/client-address";
import { findMember } from "../../core/auth/members";
import { MIN_PASSWORD_LENGTH } from "../../core/auth/passwords";
import { loginRateLimiter } from "../../core/auth/rate-limiter";
import { requestSession } from "../../core/auth/request-session";
import { setSessionCookies } from "../../core/auth/sessions";
import { redirectTo } from "../../core/errors";
import { redirectWithFlash } from "../flash";
import { memberPage } from "../member-layout";
import { accountSettings } from "./account-settings";
import { phoneMessages } from "./member-notification-routes";
import { browserNotifications } from "./web-push-routes";
import { formValue, page } from "./responses";
import { settingsPage } from "./settings";
import type { SettingsRoutesDeps } from "./settings-routes";

const ADMIN_ACCOUNT = "/settings?section=account";
const MEMBER_ACCOUNT = { title: "Your account", active: "/account" } as const;

function memberAccount(deps: SettingsRoutesDeps, { userId }: Session, rejection?: Rejection): Response {
  const signsInWithJellyfin = (findMember(deps.db, userId)?.jellyfinId ?? null) !== null;
  const body = `${accountSettings(rejection?.error, signsInWithJellyfin)}${phoneMessages(deps, userId)}${browserNotifications(deps, userId)}`;
  return memberPage(body, { ...MEMBER_ACCOUNT, settings: deps.settings, status: rejection?.status });
}

interface Rejection {
  readonly status: 400 | 429;
  readonly error: string;
}

function rejected(deps: SettingsRoutesDeps, session: Session, rejection: Rejection): Response {
  if (session.role !== "admin") {
    return memberAccount(deps, session, rejection);
  }
  const { status, error } = rejection;
  const body = settingsPage({
    section: "account",
    settings: deps.settings,
    modules: deps.modules,
    db: deps.db,
    logger: deps.logger,
    silent: deps.downloadsService.silentClients(),
    attempt: { error, values: {} },
  });
  return page(deps, body, "Settings", "/settings", status, "Wiring, sources and standards");
}

export function withAccountRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const sessionOf = (request: Request): Session | null => requestSession(deps.db, request);
  return (app as Elysia)
    .get("/account", ({ request }): Response => {
      const session = sessionOf(request);
      return session?.role === "member" ? memberAccount(deps, session) : redirectTo(ADMIN_ACCOUNT);
    })
    .post("/account/password", async ({ request, server }): Promise<Response> => {
      const session = sessionOf(request);
      if (session === null) {
        return redirectTo("/login");
      }
      const form = await request.formData();
      const next = formValue(form, "newPassword") ?? "";
      if (next.length < MIN_PASSWORD_LENGTH) {
        return rejected(deps, session, {
          status: 400,
          error: "Enter a new password of at least eight characters.",
        });
      }
      if (next !== formValue(form, "repeatPassword")) {
        return rejected(deps, session, { status: 400, error: "The two new passwords are not the same." });
      }
      const current = formValue(form, "currentPassword") ?? "";
      const address = clientAddress(server, request, deps.trustedProxies);
      if (!loginRateLimiter.take(address)) {
        return rejected(deps, session, { status: 429, error: "Too many attempts. Try again in 15 minutes." });
      }
      const renewed = await changePassword(deps.db, session.userId, { current, next });
      if (renewed === null) {
        return rejected(deps, session, { status: 400, error: "The current password is wrong." });
      }
      loginRateLimiter.clear(address);
      deps.logger.info("password changed", {});
      const response = redirectWithFlash(session.role === "admin" ? ADMIN_ACCOUNT : "/account", {
        type: "success",
        message: "Password changed. Every other device is logged out.",
      });
      return setSessionCookies(response, request, renewed);
    })
    .post("/account/logout", ({ request }): Response => {
      const session = sessionOf(request);
      if (session !== null) {
        endSessions(deps.db, session.userId);
        deps.logger.info("all sessions ended", {});
      }
      return setSessionCookies(redirectTo("/login"), request, null);
    });
}
