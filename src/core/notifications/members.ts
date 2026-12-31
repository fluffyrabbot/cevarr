import type { Database } from "bun:sqlite";
import type { EventBus } from "../events";
import type { Logger } from "../logging";
import type { Requests } from "../requests/requests";
import type { SettingsService } from "../settings";
import { notifyMemberPush } from "../web-push/service";
import type { WebPushTransportOptions } from "../web-push/service";
import { dated } from "./messages";
import type { Notifier, Recipient } from "./notifier";
import { ntfy } from "./ntfy";
import { channelValues } from "./settings";

/** Members choose a topic only: the server is the one the admin entered, so no message goes to another host. */

/** The ntfy server members get their messages from; null while there is none. */
export function memberServer(settings: SettingsService): string | null {
  const { server = "" } = channelValues(settings, ntfy);
  return server === "" ? null : server;
}

/** Null without one, and for an account that is disabled, gone or the admin's. */
export function topicOf(db: Readonly<Database>, userId: string): string | null {
  const row = db
    .query<{ topic: string | null }, [string]>(
      "SELECT ntfy_topic AS topic FROM users WHERE id = ? AND role = 'member' AND disabled_at IS NULL",
    )
    .get(userId);
  return row?.topic ?? null;
}

/** False when ntfy has no such topics. An empty one ends the messages. */
export function saveTopic(db: Readonly<Database>, userId: string, typed: string): boolean {
  const topic = typed === "" ? null : ntfy.fields.find(({ id }) => id === "topic")?.parse(typed);
  if (topic === undefined || (topic === null && typed !== "")) {
    return false;
  }
  db.prepare("UPDATE users SET ntfy_topic = ? WHERE id = ? AND role = 'member'").run(topic, userId);
  return true;
}

export function memberRecipient(db: Readonly<Database>, settings: SettingsService, userId: string): Recipient {
  return {
    id: `member ${userId}`,
    adapter: ntfy,
    values: () => {
      const topic = topicOf(db, userId);
      return topic === null || memberServer(settings) === null ? null : { ...channelValues(settings, ntfy), topic };
    },
  };
}

/** Tells a member on ntfy (if configured) and Web Push (if enabled) when a request is refused. */
export function notifyMemberRequestRefused(
  options: {
    readonly db: Database;
    readonly settings: SettingsService;
    readonly logger: Logger;
    readonly notifier?: Pick<Notifier, "tellOne">;
    readonly webPush?: WebPushTransportOptions;
  },
  request: { readonly userId: string; readonly title: string; readonly year: number | null },
  reason: string,
): void {
  const { db, settings, logger, notifier, webPush } = options;
  const message = {
    event: "request",
    title: `${dated(request.title, request.year)} was refused`,
    message: reason === "" ? "Check your requests list." : reason,
  } as const;
  if (notifier !== undefined) {
    const recipient = memberRecipient(db, settings, request.userId);
    if (recipient.values() !== null) {
      notifier.tellOne(recipient, message, "requests were refused");
    }
  }
  notifyMemberPush({ db, settings, logger, webPush }, request.userId, {
    title: message.title,
    body: message.message,
    url: "/requests",
  });
}

/** Tells members when a title they asked for is complete. */
export function connectMemberNotifications(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly bus: Pick<EventBus, "subscribe">;
  readonly requests: Pick<Requests, "arrived">;
  readonly notifier: Pick<Notifier, "tellOne">;
  readonly webPush?: WebPushTransportOptions;
}): void {
  const { db, settings, logger, bus, requests, notifier, webPush } = options;
  bus.subscribe({
    event: "import.finished",
    handler: ({ itemId }) => {
      try {
        for (const { userId, title, year } of requests.arrived(itemId)) {
          const recipient = memberRecipient(db, settings, userId);
          const message = {
            event: "import",
            title: `${dated(title, year)} is ready`,
            message: "You asked for it.",
          } as const;
          if (recipient.values() !== null) {
            notifier.tellOne(recipient, message, "titles are ready");
          }
          notifyMemberPush({ db, settings, logger, webPush }, userId, {
            title: message.title,
            body: message.message,
            url: "/requests",
          });
        }
      } catch (error) {
        logger.error("telling a member failed", { itemId, error });
      }
    },
  });
}
