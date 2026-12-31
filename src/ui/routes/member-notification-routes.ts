/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Session } from "../../core/auth/auth";
import { requestSession } from "../../core/auth/request-session";
import { redirectTo } from "../../core/errors";
import { memberRecipient, memberServer, saveTopic, topicOf } from "../../core/notifications/members";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { phoneMessagesCard } from "./member-notification-card";
import type { NotificationRoutesDeps } from "./notification-routes";
import { formValue } from "./responses";

type Deps = NotificationRoutesDeps & { readonly db: Database };

/** A member could otherwise have Cevarr flood the server, which then refuses everyone's messages. */
export const TEST_EVERY_MS = 30_000;

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/account", { type, message });
}

/** Empty while the admin has not entered a server. */
export function phoneMessages({ db, settings, notifier }: Deps, userId: string): string {
  const server = memberServer(settings);
  const { id } = memberRecipient(db, settings, userId);
  return server === null
    ? ""
    : phoneMessagesCard({ server, topic: topicOf(db, userId), error: notifier?.errorOf(id) ?? null });
}

export function withMemberNotificationRoutes(app: AnyElysia, deps: Deps): AnyElysia {
  const { db, settings, logger, notifier } = deps;
  const lastTests = new Map<string, number>();

  /** The member, when there is a server to send to. */
  function memberOf(request: Request): Session | null {
    const session = requestSession(db, request);
    return session?.role === "member" && memberServer(settings) !== null ? session : null;
  }

  return (app as Elysia)
    .post("/account/notifications", async ({ request }): Promise<Response> => {
      const session = memberOf(request);
      if (session === null) {
        return redirectTo("/account");
      }
      const form = await request.formData();
      const topic = formValue(form, "topic")?.trim() ?? "";
      if (!saveTopic(db, session.userId, topic)) {
        return back("error", "Not saved. A topic has up to 64 letters, digits, - and _.");
      }
      notifier?.forgetError(memberRecipient(db, settings, session.userId).id);
      logger.info("member topic saved", { on: topic !== "" });
      return topic === ""
        ? back("success", "You get no messages on your phone.")
        : back("success", "Saved. Send a test to see whether it arrives.");
    })
    .post("/account/notifications/test", async ({ request }): Promise<Response> => {
      const session = memberOf(request);
      if (session === null || notifier === undefined) {
        return redirectTo("/account");
      }
      const { userId } = session;
      if (topicOf(db, userId) === null) {
        return back("error", "Enter a topic first.");
      }
      if (Date.now() - (lastTests.get(userId) ?? 0) < TEST_EVERY_MS) {
        return back("error", "A test was sent just now. Wait half a minute for the next one.");
      }
      lastTests.set(userId, Date.now());
      const delivery = await notifier.testOne(memberRecipient(db, settings, userId));
      return delivery.ok ? back("success", "Test message sent.") : back("error", `Not sent. ${delivery.reason}`);
    });
}
