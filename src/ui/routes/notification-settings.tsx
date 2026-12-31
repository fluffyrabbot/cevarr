import { memberServer } from "../../core/notifications/members";
import type { Notifier } from "../../core/notifications/notifier";
import { ntfy } from "../../core/notifications/ntfy";
import {
  channelEvents,
  channelValues,
  fieldKey,
  isSetUp,
  NOTIFICATION_CHANNELS,
} from "../../core/notifications/settings";
import { NOTIFICATION_EVENTS } from "../../core/notifications/types";
import type { ChannelField, NotificationAdapter } from "../../core/notifications/types";
import type { SettingsService } from "../../core/settings";
import { isWebPushEnabled, WEB_PUSH_ENABLED, WEB_PUSH_SUBJECT } from "../../core/web-push/keys";
import { asString, badge, escapeHtml } from "../html";

function fieldRow(channelId: string, field: ChannelField, settings: SettingsService): string {
  const key = fieldKey(channelId, field.id);
  const id = `${channelId}-${field.id}`;
  const masked = field.secret ? settings.mask(key) : undefined;
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        {field.label}
      </label>
      <input
        id={id}
        name={field.id}
        type={field.secret ? "password" : "text"}
        class="form__control"
        value={field.secret ? undefined : escapeHtml(settings.get(key) ?? "")}
        placeholder={field.example}
        autocomplete="off"
        aria-describedby={`${id}-hint`}
      />
      <p class="form__hint" id={`${id}-hint`}>
        {field.hint}
        {masked === undefined ? "" : ` Saved: ${escapeHtml(masked)}. Leave blank to keep it.`}
      </p>
    </div>,
  );
}

function eventChoices(channelId: string, settings: SettingsService): string {
  const chosen = channelEvents(settings, channelId);
  return asString(
    <fieldset class="form__field">
      <legend class="form__label">Send a message when</legend>
      {NOTIFICATION_EVENTS.map(({ id, label }) =>
        asString(
          <label class="checkbox" for={`${channelId}-event-${id}`}>
            <input
              id={`${channelId}-event-${id}`}
              name={`event-${id}`}
              type="checkbox"
              checked={chosen.includes(id) ? true : undefined}
            />
            <span>{label}</span>
          </label>,
        ),
      )}
    </fieldset>,
  );
}

function channelForm({ id, fields }: NotificationAdapter, settings: SettingsService): string {
  return asString(
    <form method="post" action={`/settings/notifications/${id}`} class="form mt-4">
      {fields.map((field) => fieldRow(id, field, settings)).join("")}
      {eventChoices(id, settings)}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Save
        </button>
      </div>
    </form>,
  );
}

function channelActions({ id, name }: NotificationAdapter, on: boolean): string {
  const base = `/settings/notifications/${id}`;
  return asString(
    <div class="flex gap-2 flex-wrap mt-4">
      {on ? (
        <form method="post" action={`${base}/test`}>
          <button type="submit" class="button button--small" aria-label={`Send a test message to ${name}`}>
            Send a test
          </button>
        </form>
      ) : undefined}
      <form method="post" action={`${base}/remove`} data-confirm={`Remove ${name} and what is saved for it?`}>
        <button type="submit" class="button button--small button--danger-ghost" aria-label={`Remove ${name}`}>
          Remove
        </button>
      </form>
    </div>,
  );
}

function channelCard(adapter: NotificationAdapter, settings: SettingsService, error: string | null): string {
  const { id, name, description } = adapter;
  const on = isSetUp(settings, adapter);
  const saved = Object.values(channelValues(settings, adapter)).some((value) => value !== "");
  const membersOnly = !on && adapter === ntfy && memberServer(settings) !== null;
  const offBadge = membersOnly ? badge("available", "for members") : badge("skipped", "off");
  const onBadge = error === null ? badge("available", "on") : badge("failed", "failing");
  return asString(
    <article class="card" id={id}>
      <div class="section-head">
        <h2 class="card__title">{name}</h2>
        {on ? onBadge : offBadge}
      </div>
      <p>{description}</p>
      {membersOnly ? (
        <p class="text-muted">Members get their messages through this server. Without a topic you get none yourself.</p>
      ) : undefined}
      {on && error !== null ? <p class="text-muted">Last message not sent. {escapeHtml(error)}</p> : undefined}
      {saved ? channelActions(adapter, on) : undefined}
      <details class="settings-add mt-4">
        <summary class="button settings-add__toggle">{saved ? "Change" : `Set up ${name}`}</summary>
        {channelForm(adapter, settings)}
      </details>
    </article>,
  );
}

function browserNotificationsSettingsCard(settings: SettingsService): string {
  const on = isWebPushEnabled(settings);
  const enabledChecked = settings.get(WEB_PUSH_ENABLED) === "true";
  const subject = settings.get(WEB_PUSH_SUBJECT) ?? "";
  return asString(
    <article class="card mt-4" id="web-push">
      <div class="section-head">
        <h2 class="card__title">Browser notifications</h2>
        {on ? badge("available", "on") : badge("skipped", "off")}
      </div>
      <p>
        Browser notifications for members, beside ntfy. Needs HTTPS (on an iPhone, add Cevarr to the Home Screen first).
      </p>
      {on ? (
        <div class="flex gap-2 flex-wrap mt-4">
          <form
            method="post"
            action="/settings/notifications/web-push/remove"
            data-confirm="Turn off browser notifications for all members?"
          >
            <button type="submit" class="button button--small button--danger-ghost">
              Turn off
            </button>
          </form>
        </div>
      ) : undefined}
      <details class="settings-add mt-4">
        <summary class="button settings-add__toggle">{on ? "Change" : "Set up Browser notifications"}</summary>
        <form method="post" action="/settings/notifications/web-push" class="form mt-4">
          <label class="checkbox" for="web-push-enabled">
            <input id="web-push-enabled" name="enabled" type="checkbox" checked={enabledChecked ? true : undefined} />
            <span>Enable browser notifications for members</span>
          </label>
          <div class="form__field">
            <label class="form__label" for="web-push-subject">
              Contact address
            </label>
            <input
              id="web-push-subject"
              name="subject"
              type="text"
              class="form__control"
              value={escapeHtml(subject)}
              placeholder="mailto:admin@example.com"
              autocomplete="off"
              aria-describedby="web-push-subject-hint"
            />
            <p class="form__hint" id="web-push-subject-hint">
              A mailto: email or https:// address push services can use to contact you.
            </p>
          </div>
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              Save
            </button>
          </div>
        </form>
      </details>
    </article>,
  );
}

/** The channels messages can go to; each is off until it has an address. */
export function notificationSettings(settings: SettingsService, notifier?: Pick<Notifier, "errorOf">): string {
  return `${NOTIFICATION_CHANNELS.map((adapter) =>
    channelCard(adapter, settings, notifier?.errorOf(adapter.id) ?? null),
  ).join("")}${browserNotificationsSettingsCard(settings)}`;
}
