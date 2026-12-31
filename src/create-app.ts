/* eslint-disable import/max-dependencies -- app composition wires the core services */
import type { AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { composeStarts, idleServers, profilesFor } from "./core/compose";
import { readModules } from "./core/config";
import { readCoreSettings } from "./core/core-settings";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createGrabDecision,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createTmdbClient,
  createTvdbClient,
  withAuth,
  writeModules,
} from "./core";
import type { AppConfig, ImportPipeline, Logger } from "./core";
import { createAuthService } from "./core/auth/auth";
import { withAuthRoutes } from "./core/auth/routes";
import { signIn } from "./core/auth/sign-in";
import { createJellyfinUsers } from "./core/media-servers/jellyfin-users";
import { createMediaServers } from "./core/media-servers/servers";
import type { MediaServers } from "./core/media-servers/servers";
import { adoptFormerModules, FORMER_MODULE_IDS, MEDIA_SERVER_SETTINGS } from "./core/media-servers/settings";
import { APP_SETTINGS, createSettingsService } from "./core/settings";
import { createBackups, dailyBackupJob } from "./core/backups";
import { createScheduler } from "./core/scheduler";
import type { JobRegistry } from "./core/scheduler";
import { indexersHealth, jobsCleanup, sessionsCleanup } from "./core/job-handlers";
import { JACKETT } from "./core/indexers/jackett";
import { PROWLARR } from "./core/indexers/prowlarr";
import { sourceSyncJob } from "./core/indexers/source-sync";
import { searchAfterRemoval } from "./core/downloads/after-removal";
import { activeLibraries, LIBRARY_MODULES, libraryFor } from "./core/libraries";
import { createCoverArt } from "./core/metadata/cover-art";
import { createPosters, postersCleanupJob } from "./core/metadata/posters";
import type { Posters } from "./core/metadata/posters";
import { createMusicBrainz } from "./core/music/client";
import { bookSourceUserAgent, createBookSources } from "./core/books/client";
import { createBookCovers } from "./core/books/covers";
import { createAlbumImporter } from "./core/import/audio/album";
import { createBookImporter } from "./core/import/books/importer";
import { createBooksRepository } from "./core/books/repository";
import { createMusicRepository } from "./core/music/repository";
import type { JobDefinition } from "./core/modules";
import { goneFilesJob } from "./core/library/gone-files";
import { RECYCLE_JOB } from "./core/library/recycle";
import { createItemRefresh } from "./core/library/refresh-item";
import { createScanners } from "./core/library/scan/scanner";
import { createRequests } from "./core/requests/requests";
import { createRequestSources } from "./core/requests/sources";
import type { RequestSources } from "./core/requests/types";
import { createRestore } from "./core/restore";
import { ALL_MODULES } from "./modules";
import { posterRoutes } from "./ui/routes/poster-routes";
import { mediaServerRoutes } from "./ui/routes/media-server-routes";
import { downloadsRoutes } from "./modules/downloads/routes";
import { connectModuleEvents, createEventBus } from "./core/events";
import type { EventBus } from "./core/events";
import type { SettingsService } from "./core/settings";
import { healthJob } from "./core/notifications/health";
import { connectMemberNotifications } from "./core/notifications/members";
import { connectNotifications } from "./core/notifications/messages";
import { createNotifier } from "./core/notifications/notifier";
import type { Notifier } from "./core/notifications/notifier";
import { NOTIFICATION_SETTINGS } from "./core/notifications/settings";
import { withShellRoutes } from "./ui/routes";

const moduleIds = [...ALL_MODULES.map((manifest) => manifest.id), ...FORMER_MODULE_IDS];

/** The scheduled jobs that run whatever modules are active. */
const CORE_JOBS: readonly JobDefinition[] = [
  RECYCLE_JOB,
  {
    name: "downloads.poll",
    label: "Downloads: check progress",
    intervalMs: 10_000,
    handler: async (context): Promise<Record<string, unknown>> => {
      const removed = await context.downloadsService.poll();
      await searchAfterRemoval(context, removed);
      return removed.length === 0 ? {} : { removed: removed.length };
    },
  },
  {
    name: "indexers.health",
    label: "Indexers: test connections",
    intervalMs: 60 * 60 * 1000,
    handler: indexersHealth,
  },
  {
    name: "indexers.jackett",
    label: "Indexers: sync from Jackett",
    intervalMs: 24 * 60 * 60 * 1000,
    handler: async (context) => {
      const counts = await sourceSyncJob(JACKETT, context);
      return counts;
    },
  },
  {
    name: "indexers.prowlarr",
    label: "Indexers: sync from Prowlarr",
    intervalMs: 24 * 60 * 60 * 1000,
    handler: async (context) => {
      const counts = await sourceSyncJob(PROWLARR, context);
      return counts;
    },
  },
  {
    name: "sessions.cleanup",
    label: "Sign-ins: remove expired sessions",
    intervalMs: 60 * 60 * 1000,
    handler: sessionsCleanup,
  },
  {
    name: "jobs.cleanup",
    label: "Jobs: remove old run records",
    intervalMs: 24 * 60 * 60 * 1000,
    handler: jobsCleanup,
  },
  dailyBackupJob,
];

export interface CreateCevarrAppDeps {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly db: Database;
  readonly version: string;
  readonly publicDir: string;
}

export interface CevarrApp {
  readonly app: AnyElysia;
  readonly db: Database;
  readonly logger: Logger;
  readonly scheduler: JobRegistry;
  readonly importPipeline: ImportPipeline;
  readonly mediaServers: MediaServers;
  readonly notifier: Notifier;
}

/** "/downloads:/media": the path the download client reports, then Cevarr's own. */
function pathMappingFromEnv(
  value: string | undefined,
  logger: Logger,
): { readonly remote: string; readonly local: string }[] {
  if (value === undefined || value.trim() === "") {
    return [];
  }
  const [remote = "", local = "", ...rest] = value.split(":").map((part) => part.trim());
  if (!remote.startsWith("/") || !local.startsWith("/") || rest.length > 0) {
    logger.error("CEVARR_DOWNLOAD_CLIENT_PATH_MAPPING ignored: expected /remote:/local", { value });
    return [];
  }
  return [{ remote, local }];
}

/** The profiles worth suggesting, read anew because setup writes the modules; null when none are. */
function suggestedProfiles(config: AppConfig): readonly string[] | null {
  const { composeProfiles, modulesSetBy, configPath } = config;
  const modules = readModules(configPath).filter((id) => !FORMER_MODULE_IDS.includes(id));
  return composeProfiles === null || modulesSetBy !== null || modules.length === 0
    ? null
    : profilesFor(modules, composeProfiles);
}

/** The media servers for the active modules, with a warning about any started for nothing. */
function mediaServersFor(
  options: Parameters<typeof createMediaServers>[0],
  config: AppConfig,
): ReturnType<typeof createMediaServers> {
  const idle = idleServers(options.modules, config.composeProfiles ?? []);
  if (idle.length > 0) {
    options.logger.warn("COMPOSE_PROFILES starts media servers that no active module uses", {
      services: idle,
    });
  }
  return createMediaServers(options);
}

function notifierFor(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly bus: EventBus;
  readonly sources: RequestSources;
}): Notifier {
  const notifier = createNotifier(options);
  connectNotifications({ ...options, notifier });
  connectMemberNotifications({ ...options, notifier, requests: createRequests(options) });
  return notifier;
}

function schedulerFor({
  db,
  logger,
  registry,
  notifier,
  posters,
}: {
  readonly db: Database;
  readonly logger: Logger;
  readonly registry: ReturnType<typeof createModuleRegistry>;
  readonly notifier: Notifier;
  readonly posters: Posters;
}): JobRegistry {
  const scheduler = createScheduler({ db, logger });
  const libraries = activeLibraries(registry.modules);
  for (const job of [...registry.jobs, ...CORE_JOBS, goneFilesJob(libraries), healthJob(notifier, libraries)]) {
    scheduler.register(job);
  }
  if (libraries.some((module) => libraryFor(module).media === "video")) {
    scheduler.register(postersCleanupJob(posters));
  }
  return scheduler;
}

/**
 * Seeds a default qBittorrent download client from env vars on a fresh install,
 * so the stack works out of the box without visiting Settings.
 */
function seedDownloadClient({
  config,
  downloads,
  settings,
  logger,
}: {
  readonly config: AppConfig;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly settings: SettingsService;
  readonly logger: Logger;
}): void {
  const clientName = Bun.env.CEVARR_DOWNLOAD_CLIENT_NAME ?? "qBittorrent";
  const clientBaseUrl = Bun.env.CEVARR_DOWNLOAD_CLIENT_BASE_URL;
  const clientUsername = Bun.env.CEVARR_DOWNLOAD_CLIENT_USERNAME ?? "admin";
  const clientPassword = Bun.env.CEVARR_DOWNLOAD_CLIENT_PASSWORD ?? "";
  if (
    clientBaseUrl !== undefined &&
    clientBaseUrl !== "" &&
    (config.composeProfiles === null || composeStarts(config.composeProfiles, "qbittorrent")) &&
    downloads.listDownloadClients().length === 0
  ) {
    const categoryMap = LIBRARY_MODULES.map((module) => {
      const definition = libraryFor(module);
      const category = Bun.env[definition.downloadCategoryEnv] ?? definition.downloadCategory;
      return { module, category };
    }).filter((entry) => entry.category !== "");
    try {
      const created = downloads.createDownloadClient({
        name: clientName,
        type: "qbittorrent",
        baseUrl: clientBaseUrl,
        username: clientUsername,
        password: clientPassword,
        categoryMap,
        pathMapping: pathMappingFromEnv(Bun.env.CEVARR_DOWNLOAD_CLIENT_PATH_MAPPING, logger),
        enabled: true,
      });
      settings.set("downloads.defaultClient", String(created.id));
      logger.info("download client seeded", {
        name: clientName,
        baseUrl: clientBaseUrl,
      });
    } catch (error) {
      logger.error("failed to seed default download client", { error, name: clientName });
    }
  }
}

export function createCevarrApp(deps: CreateCevarrAppDeps): CevarrApp {
  const { config, logger, db, version, publicDir } = deps;

  // A fresh install has no config file yet. Mount every module that setup
  // selects by default, so that it works without a restart; the selected ids are
  // written by /setup.
  const activeIds =
    config.modules.length === 0 && !existsSync(config.configPath)
      ? ALL_MODULES.filter((manifest) => manifest.offByDefault !== true).map((manifest) => manifest.id)
      : config.modules.filter((id) => config.modulesSetBy !== null || !FORMER_MODULE_IDS.includes(id));
  const appSettings = [...APP_SETTINGS, ...MEDIA_SERVER_SETTINGS, ...NOTIFICATION_SETTINGS];
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds,
    appSettings,
  });

  const auth = createAuthService();
  const settings = createSettingsService(db, [...appSettings, ...registry.settings]);

  const metadata = createTmdbClient({ db, settings, logger });
  const tvdb = createTvdbClient({ db, settings, logger });
  const musicbrainz = createMusicBrainz({ settings, version });
  const coverArt = createCoverArt({ directory: path.join(config.dataDir, "covers") });
  const bookSources = createBookSources({ settings, version });
  const bookCovers = createBookCovers({
    directory: path.join(config.dataDir, "covers", "books"),
    userAgent: () => bookSourceUserAgent(version, readCoreSettings(settings).openLibraryContact),
  });
  const posters = createPosters({ directory: path.join(config.dataDir, "posters") });
  const library = createLibraryRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);

  seedDownloadClient({ config, downloads, settings, logger });

  const eventBus = createEventBus();
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    publish: eventBus.publish,
    logger,
    albums: createAlbumImporter({
      library,
      music: createMusicRepository(db),
      musicbrainz,
      coverArt,
      logger,
    }),
    books: createBookImporter({
      db,
      books: createBooksRepository(db),
      covers: bookCovers,
      logger,
    }),
  });
  const seenReleases = createSeenReleases(db);
  const grabDecision = createGrabDecision({
    db,
    library,
    releases,
    downloads,
    indexers,
    seenReleases,
    settings,
    logger,
  });
  const downloadsService = createDownloadService({
    grabDecision,
    db,
    downloads,
    library,
    releases,
    indexers,
    settings,
    logger,
    importPipeline,
    publish: eventBus.publish,
  });

  const app = createApp({
    db,
    logger,
    version,
    publicDir,
  });

  app.use(
    withAuthRoutes(app, {
      db,
      databasePath: config.databasePath,
      logger,
      appName: readCoreSettings(settings).appName,
      trustedProxies: config.trustedProxies,
      availableModules: ALL_MODULES.map((manifest) => ({
        id: manifest.id,
        name: manifest.name,
        offByDefault: manifest.offByDefault,
      })),
      currentModules: () => config.modules,
      modulesSetBy: config.modulesSetBy,
      suggestedProfiles: () => suggestedProfiles(config),
      waitingModules: () => {
        const chosen = config.modulesSetBy === null ? readModules(config.configPath) : [];
        return ALL_MODULES.filter(({ id }) => chosen.includes(id) && !activeIds.includes(id)).map(({ name }) => name);
      },
      writeModules: (modules) => {
        writeModules(config.configPath, modules);
      },
      setupRequired: () => auth.setupRequired(db),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      authenticate: async (username, password) =>
        signIn({ db, logger, jellyfin: createJellyfinUsers(settings) }, username, password),
      createSession: (userId) => auth.createSession(db, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );

  app.use(
    withAuth(app, {
      db,
      logger,
      version,
      setupRequired: () => auth.setupRequired(db),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      authenticate: async (username, password) => auth.authenticate(db, username, password),
      createSession: (userId) => auth.createSession(db, userId),
      getSession: (sessionId) => auth.getSession(db, sessionId),
      rotateSession: (sessionId, userId) => auth.rotateSession(db, sessionId, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );

  const moduleContext = {
    db,
    config,
    logger,
    settings,
    metadata,
    tvdb,
    musicbrainz,
    coverArt,
    bookSources,
    bookCovers,
    library,
    indexers,
    releases,
    downloads,
    downloadsService,
    importPipeline,
    seenReleases,
    grabDecision,
    publish: eventBus.publish,
  };
  connectModuleEvents({ bus: eventBus, modules: registry.modules, context: moduleContext });

  if (existsSync(config.configPath)) {
    adoptFormerModules(settings, config.savedModules);
  }
  const mediaServers = mediaServersFor({ db, settings, logger, bus: eventBus, modules: activeIds }, config);

  const requestSources = createRequestSources(registry.modules, moduleContext);
  const notifier = notifierFor({ db, settings, logger, bus: eventBus, sources: requestSources });
  const scheduler = schedulerFor({ db, logger, registry, notifier, posters });

  app.use(
    withShellRoutes(app, {
      version,
      db,
      logger,
      trustedProxies: config.trustedProxies,
      settings,
      downloadsService,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
      modulesSetBy: config.modulesSetBy,
      suggestedProfiles: () => suggestedProfiles(config),
      search: moduleContext,
      refreshItem: createItemRefresh(registry.modules, moduleContext),
      scanners: createScanners(registry.modules, moduleContext),
      requestSources,
      publish: eventBus.publish,
      backups: createBackups({ db, config }),
      restore: createRestore({ db, config, moduleIds }),
      notifier,
      publicDir,
      mediaServers: mediaServers.list,
      dataDir: config.dataDir,
      jobs: {
        list: () =>
          scheduler.list().map((job) => ({
            name: job.name,
            label: job.label,
            intervalMs: job.intervalMs,
            nextRunAt: scheduler.nextRunAt(job.name),
          })),
        isRunning: scheduler.isRunning,
        // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
        run: async (jobName: string) => scheduler.run(jobName, moduleContext),
        listRuns: scheduler.listRuns,
      },
    }),
  );

  app
    .use(posterRoutes(posters, logger))
    .use(mediaServerRoutes({ settings, composeProfiles: config.composeProfiles }, mediaServers.list));

  for (const manifest of registry.modules) {
    app.use(manifest.routes(moduleContext));
  }

  app.use(
    downloadsRoutes({
      logger,
      settings,
      library,
      downloads,
      downloadsService,
      modules: registry.modules,
      search: moduleContext,
    }),
  );

  scheduler.start(moduleContext);

  return { app, db, logger, scheduler, importPipeline, mediaServers, notifier };
}
