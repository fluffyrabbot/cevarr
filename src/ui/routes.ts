/* eslint-disable import/max-dependencies -- shell routes compose the core services */
import type { DownloadService } from "../core/downloads/service";
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { TrustedProxies } from "../core/auth/client-address";
import type { Backups } from "../core/backups";
import type { Restore } from "../core/restore";
import { readCoreSettings } from "../core/core-settings";
import type { Logger } from "../core/logging";
import type { ModuleManifest, NavEntry, PublishEvent } from "../core/modules";
import type { SearchAndGrabDeps } from "../core/search-and-grab";
import type { SettingsService } from "../core/settings";
import type { MetadataProvider } from "../core/metadata/types";
import { todayIn } from "../core/day";
import { registerModuleNavigation } from "./layout";
import { errorPage, page } from "./routes/responses";
import { withAccessRoutes } from "./routes/access-routes";
import { withCustomFormatRoutes } from "./routes/custom-format-routes";
import { withApiRoutes } from "./routes/api-routes";
import { withAccountRoutes } from "./routes/account-routes";
import { withBackupRoutes } from "./routes/backup-routes";
import { withJellyfinMemberRoutes } from "./routes/jellyfin-member-routes";
import { withMemberRoutes } from "./routes/member-routes";
import { withMemberNotificationRoutes } from "./routes/member-notification-routes";
import { withNotificationRoutes } from "./routes/notification-routes";
import type { NotificationRoutesDeps } from "./routes/notification-routes";
import { withWebPushRoutes } from "./routes/web-push-routes";
import type { WebPushTransportOptions } from "../core/web-push/service";
import { withRequestRoutes } from "./routes/request-routes";
import type { RequestRoutesDeps } from "./routes/request-routes";
import { calendarControls, monthView, weekRange, weekView } from "./routes/calendar";
import type { CalendarContext } from "./routes/calendar";
import { dashboardPage } from "./routes/dashboard";
import type { JobsBridge } from "./routes/settings";
import { withSettingsRoutes } from "./routes/settings-routes";
import { withImportRoutes } from "./routes/import-routes";
import { withScanRoutes } from "./routes/scan-routes";
import type { ScanRoutesDeps } from "./routes/scan-routes";
import { withSearchRoutes } from "./routes/search-routes";
import { withRecycleRoutes } from "./routes/recycle-routes";
import { withUndoRoutes } from "./routes/undo-routes";
import { withWantedRoutes } from "./routes/wanted";
import { healthPage } from "./routes/health";
import type { HealthPageDeps } from "./routes/health";
import { helpPage } from "./routes/help";
import { historyPage } from "./routes/history";
import { recentlyDeletedPage } from "./routes/recently-deleted";

export interface ShellRoutesDeps {
  readonly version?: string;
  readonly db: Database;
  readonly logger: Logger;
  readonly trustedProxies?: TrustedProxies;
  readonly settings: SettingsService;
  readonly downloadsService: Parameters<typeof withUndoRoutes>[1]["downloadsService"] &
    Pick<DownloadService, "silentClients" | "lastAnswer" | "secondsLeft">;
  readonly metadata: MetadataProvider;
  readonly nav?: readonly NavEntry[];
  readonly modules?: readonly ModuleManifest[];
  /** The variable that chose the modules. */
  readonly modulesSetBy?: string | null;
  readonly suggestedProfiles?: () => readonly string[] | null;
  readonly publish?: PublishEvent;
  readonly jobs?: JobsBridge;
  readonly mediaServers?: HealthPageDeps["mediaServers"];
  readonly dataDir?: string;
  readonly backups?: Backups;
  readonly restore?: Restore;
  readonly notifier?: NotificationRoutesDeps["notifier"] & RequestRoutesDeps["notifier"];
  readonly publicDir?: string;
  readonly webPush?: WebPushTransportOptions;
  /** What searching from the wanted page needs; without it the page offers no bulk search. */
  readonly search?: SearchAndGrabDeps;
  /** Fetches the details of what a scan adds. */
  readonly refreshItem?: ScanRoutesDeps["refreshItem"];
  /** How a scan reads the libraries that hold no videos. */
  readonly scanners?: ScanRoutesDeps["scanners"];
  /** Where members find titles to ask for. */
  readonly requestSources?: RequestRoutesDeps["requestSources"];
}

function calendarMessage(deps: ShellRoutesDeps, message: string): Response {
  return errorPage(deps, "Calendar", message, 400);
}

export function withShellRoutes(app: Elysia, deps: ShellRoutesDeps): AnyElysia {
  registerModuleNavigation(deps.settings, deps.nav ?? []);
  const timezone = (): string => readCoreSettings(deps.settings).timezone;

  const shell = app
    .get("/", (): Response =>
      page(
        deps,
        dashboardPage({
          deps,
          // An air date is a calendar date, so it is read and shown in UTC.
          formatDay: (date) =>
            new Intl.DateTimeFormat("en-GB", {
              day: "numeric",
              month: "short",
              timeZone: "UTC",
            }).format(new Date(date ?? "")),
          formatDateTime: (createdAt, tz) =>
            new Intl.DateTimeFormat("en-GB", {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: tz,
            }).format(new Date(createdAt)),
        }),
        "Dashboard",
        "/",
        200,
        "Overview of the library",
      ),
    )
    .get("/calendar", ({ request }): Response => {
      const url = new URL(request.url);
      const monitored = url.searchParams.get("monitored") === "true";
      const view = url.searchParams.get("view") === "month" ? "month" : "week";
      const dateRaw = url.searchParams.get("date");
      const today = todayIn(timezone());
      const referenceDate = new Date(`${dateRaw ?? today}T00:00:00Z`);
      if (Number.isNaN(referenceDate.getTime())) {
        return calendarMessage(deps, "That date could not be read. Pick a date and try again.");
      }

      const { from, to } = weekRange(referenceDate);
      const context: CalendarContext = {
        deps,
        date: referenceDate.toISOString().slice(0, 10),
        from,
        to,
        monitored,
        timezone: timezone(),
      };
      const body = `${calendarControls({
        view,
        referenceDate,
        monitored,
        from,
        to,
        today,
      })}
      ${view === "week" ? weekView(context) : monthView(context)}`;

      return page(
        deps,
        body,
        "Calendar",
        "/calendar",
        200,
        view === "week" ? "What comes out, week by week" : "Month at a glance",
      );
    })
    // `/health` answers container health checks.
    .get("/system", async (): Promise<Response> => {
      const { body, subtitle } = await healthPage(deps);
      return page(deps, body, "Health", "/system", 200, subtitle);
    })
    .get("/help", (): Response => page(deps, helpPage(), "Help", "/help"))
    .get("/history", ({ request }): Response => {
      const result = historyPage({
        db: deps.db,
        logger: deps.logger,
        timezone,
        searchParams: new URL(request.url).searchParams,
      });
      return page(deps, result.body, result.title, result.active, 200, result.subtitle);
    })
    .get("/recently-deleted", (): Response => {
      const result = recentlyDeletedPage({
        db: deps.db,
        settings: deps.settings,
        timezone,
      });
      const { body, title, active, subtitle, crumb } = result;
      return page(deps, body, title, active, 200, subtitle, crumb);
    });

  const withSearch = withSearchRoutes(shell, deps);
  const withSettings = withCustomFormatRoutes(withSettingsRoutes(withSearch, deps), deps);
  const withAccess = withApiRoutes(withAccessRoutes(withSettings, deps), deps);
  const withAccounts = withJellyfinMemberRoutes(withMemberRoutes(withAccountRoutes(withAccess, deps), deps), deps);
  const withPhone = withWebPushRoutes(
    withMemberNotificationRoutes(withNotificationRoutes(withAccounts, deps), deps),
    deps,
  );
  const withRequests = withRequestRoutes(withPhone, deps);
  const withUndo = withRecycleRoutes(withUndoRoutes(withBackupRoutes(withRequests, deps), deps), deps);
  return withWantedRoutes(withImportRoutes(withScanRoutes(withUndo, deps), deps), deps);
}
