import { asString, badge, escapeHtml, formatDateTime } from "../html";
import type { WebPushDeviceRow } from "../../core/web-push/repository";

export interface PhoneMessages {
  /** The ntfy server the admin entered. */
  readonly server: string;
  readonly topic: string | null;
  /** Why the last message did not get through. */
  readonly error: string | null;
}

/** Where a member enters the topic that messages on the phone go to. */
export function phoneMessagesCard({ server, topic, error }: PhoneMessages): string {
  const on = topic !== null;
  const state = error === null ? badge("available", "on") : badge("failed", "failing");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Messages on your phone</h2>
        {on ? state : badge("skipped", "off")}
      </div>
      <p>Hear when something you asked for is ready.</p>
      {on && error !== null ? <p class="text-muted">Last message not sent. {escapeHtml(error)}</p> : undefined}
      <form method="post" action="/account/notifications" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="topic">
            Topic
          </label>
          <input
            id="topic"
            name="topic"
            type="text"
            class="form__control"
            value={escapeHtml(topic ?? "")}
            maxlength={64}
            pattern="[A-Za-z0-9_\-]+"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            aria-describedby="topic-hint"
          />
          <p class="form__hint" id="topic-hint">
            Install the app ntfy and subscribe to a topic on the server {escapeHtml(server)}, then enter the same topic
            here. Who knows the topic can read along, so choose one that is hard to guess: letters, digits, - and _.
            Leave it empty to get no messages.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save topic
          </button>
        </div>
      </form>
      {on ? (
        <form method="post" action="/account/notifications/test" class="mt-4">
          <button type="submit" class="button button--small">
            Send a test
          </button>
        </form>
      ) : undefined}
    </article>,
  );
}

export interface BrowserNotifications {
  readonly vapidPublicKey: string;
  readonly devices: readonly WebPushDeviceRow[];
  readonly timezone: string;
}

function deviceRow(device: WebPushDeviceRow, timezone: string): string {
  const label = device.label === "" ? "Browser" : device.label;
  const lastUsed =
    device.lastUsedAt === null ? "Never used" : `Last sent ${formatDateTime(device.lastUsedAt, timezone)}`;
  return asString(
    <tr>
      <td data-label="Device" class="table__break">
        {escapeHtml(label)}
      </td>
      <td data-label="Activity" class="text-muted">
        {escapeHtml(lastUsed)}
      </td>
      <td data-label="">
        <form method="post" action="/account/push/remove">
          <input type="hidden" name="id" value={String(device.id)} />
          <button type="submit" class="button button--danger-ghost" aria-label={`Remove ${escapeHtml(label)}`}>
            Remove
          </button>
        </form>
      </td>
    </tr>,
  );
}

/** Where a member enables or removes browser push notifications for each device. */
export function browserNotificationsCard({ vapidPublicKey, devices, timezone }: BrowserNotifications): string {
  const on = devices.length > 0;
  return asString(
    <article class="card mt-4" id="browser-notifications">
      <div class="section-head">
        <h2 class="card__title">Notifications in this browser</h2>
        {on ? badge("available", "on") : badge("skipped", "off")}
      </div>
      <p>
        Hear when something you asked for is ready or refused. Needs HTTPS (on an iPhone, add Cevarr to the Home Screen
        first).
      </p>
      <p class="text-muted" id="web-push-status" role="status" aria-live="polite" hidden></p>
      <noscript>
        <p class="text-muted mt-4">
          JavaScript is needed to turn notifications on or off for this browser. Saved devices can still be removed or
          tested below.
        </p>
      </noscript>
      <form
        method="post"
        action="/account/push"
        id="web-push-form"
        class="form mt-4"
        data-vapid-key={escapeHtml(vapidPublicKey)}
        data-sw-url="/sw.js"
        data-unsubscribe-url="/account/push/remove"
      >
        <div class="form__actions">
          <button type="button" id="web-push-toggle" class="button button--primary" hidden>
            Enable in this browser
          </button>
        </div>
      </form>
      {on ? (
        <>
          <div class="table-wrap table-wrap--cards mt-4">
            <table class="table">
              <thead>
                <tr>
                  <th>Device</th>
                  <th>Activity</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>{devices.map((device) => deviceRow(device, timezone)).join("")}</tbody>
            </table>
          </div>
          <form method="post" action="/account/push/test" class="mt-4">
            <button type="submit" class="button">
              Send a test
            </button>
          </form>
        </>
      ) : undefined}
      <script src="/js/web-push.js" defer></script>
    </article>,
  );
}
