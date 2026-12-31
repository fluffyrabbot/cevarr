/* eslint-disable import/max-dependencies -- the fixture composes a whole app */
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
  withAuth,
} from "../../src/core";
import type { Database } from "bun:sqlite";
import { createAuthService } from "../../src/core/auth/auth";
import { withAuthRoutes } from "../../src/core/auth/routes";
import { signIn } from "../../src/core/auth/sign-in";
import { createJellyfinUsers } from "../../src/core/media-servers/jellyfin-users";
import { MEDIA_SERVER_SETTINGS } from "../../src/core/media-servers/settings";
import { createItemRefresh } from "../../src/core/library/refresh-item";
import { createScanners } from "../../src/core/library/scan/scanner";
import { createRequests } from "../../src/core/requests/requests";
import { createRequestSources } from "../../src/core/requests/sources";
import { createEventBus } from "../../src/core/events";
import type { EventBus } from "../../src/core/events";
import { connectMemberNotifications } from "../../src/core/notifications/members";
import { connectNotifications } from "../../src/core/notifications/messages";
import { createNotifier } from "../../src/core/notifications/notifier";
import type { Notifier } from "../../src/core/notifications/notifier";
import { NOTIFICATION_SETTINGS } from "../../src/core/notifications/settings";
import type { WebPushTransportOptions } from "../../src/core/web-push/service";
import { createLibraryRepository } from "../../src/core/library/repository";
import type { LibraryRepository } from "../../src/core/library/repository";
import type { MetadataProvider } from "../../src/core/metadata/types";
import type { MusicBrainzClient } from "../../src/core/metadata/musicbrainz";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import type { BookSources } from "../../src/core/books/client";
import type { BookCovers } from "../../src/core/books/covers";
import { createBooksRepository } from "../../src/core/books/repository";
import { createBookImporter } from "../../src/core/import/books/importer";
import { APP_SETTINGS } from "../../src/core/settings";
import type { SettingsService } from "../../src/core/settings";
import { ALL_MODULES } from "../../src/modules";
import { withShellRoutes } from "../../src/ui/routes";
import type { JobsBridge } from "../../src/ui/routes/settings";
import { createTestDatabase } from "./database";
import type { TestDatabase } from "./database";
import { testGrabDecision } from "./grab-decision";
import { discardLogLine } from "./logs";
import { loadCoreMigrations } from "./migrations";

export const PAST = "2020-01-05";
export const FUTURE = "2099-01-05";

export interface AppOptions {
  /** Stands in for TMDB. */
  readonly metadata?: MetadataProvider;
  readonly modules?: readonly string[];
  /** With sign-in and the CSRF check in front of every page. */
  readonly auth?: boolean;
  readonly jobs?: JobsBridge;
  readonly mediaServers?: Parameters<typeof withShellRoutes>[1]["mediaServers"];
  readonly musicbrainz?: MusicBrainzClient;
  readonly bookSources?: BookSources;
  readonly bookCovers?: BookCovers;
  /** Shorter waits for download clients. */
  readonly timeouts?: Parameters<typeof createDownloadService>[0]["timeouts"];
  readonly publicDir?: string;
  readonly webPush?: WebPushTransportOptions;
}

export interface Page {
  readonly status: number;
  readonly html: string;
  readonly response: Response;
}

type Form = readonly (readonly [string, string])[];

interface Place {
  readonly seriesId: number;
  readonly seasonId: number;
  readonly number: number;
}

interface EpisodeValues {
  readonly title?: string;
  readonly airDate?: string | null;
  readonly absolute?: number;
  readonly monitored?: boolean;
}

export interface LibraryApp {
  /** Sends without the usual pause, and tries once. */
  readonly notifier: Notifier;
  readonly publish: EventBus["publish"];
  readonly app: ReturnType<typeof createApp>;
  readonly db: Database;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: LibraryRepository;
  readonly releases: ReturnType<typeof createReleasesRepository>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly indexers: ReturnType<typeof createIndexerRegistry>;
  readonly downloadsService: ReturnType<typeof createDownloadService>;
  readonly insert: (table: string, row: Record<string, string | number | null>) => number;
  readonly addSeries: (title?: string, monitor?: boolean) => number;
  readonly addSeason: (seriesId: number, number: number) => number;
  readonly addEpisode: (place: Place, values?: EpisodeValues) => number;
  readonly addMovie: (title: string, releaseDate?: string | null, monitor?: boolean) => number;
  readonly addAlbum: (title: string, releaseDate?: string | null, monitor?: boolean) => number;
  readonly addFile: (
    itemId: number,
    name: string,
    values?: { readonly episodes?: readonly number[]; readonly path?: string },
  ) => number;
  readonly get: (path: string, headers?: Record<string, string>) => Promise<Page>;
  readonly post: (path: string, form?: Form, headers?: Record<string, string>) => Promise<Response>;
  readonly close: () => void;
}

/** Sign-in and the CSRF check, with one account: admin / correct-horse. */
async function requireSignIn({
  app,
  db,
  databasePath,
  logger,
  settings,
}: {
  readonly settings: SettingsService;
  readonly app: ReturnType<typeof createApp>;
  readonly db: Database;
  readonly databasePath: string;
  readonly logger: ReturnType<typeof createLogger>;
}): Promise<void> {
  const auth = createAuthService();
  async function createAdmin(username: string, password: string): ReturnType<typeof auth.createAdmin> {
    const session = await auth.createAdmin(db, username, password);
    return session;
  }
  async function authenticate(username: string, password: string): ReturnType<typeof auth.authenticate> {
    const session = await signIn({ db, logger, jellyfin: createJellyfinUsers(settings) }, username, password);
    return session;
  }
  await createAdmin("admin", "correct-horse");
  app.use(
    withAuthRoutes(app, {
      db,
      databasePath,
      logger,
      availableModules: [],
      currentModules: () => [],
      writeModules: (): void => undefined,
      setupRequired: () => auth.setupRequired(db),
      createAdmin,
      authenticate,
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
      version: "0.1.0",
      setupRequired: () => auth.setupRequired(db),
      createAdmin,
      authenticate,
      createSession: (userId) => auth.createSession(db, userId),
      getSession: (sessionId) => auth.getSession(db, sessionId),
      rotateSession: (sessionId, userId) => auth.rotateSession(db, sessionId, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );
}

/** The whole app with its shell pages, over an empty library. */
export async function bootLibraryApp(options: AppOptions = {}): Promise<LibraryApp> {
  const database: TestDatabase = createTestDatabase("cevarr-library-app-");
  const { db, databasePath, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: options.modules ?? ["tv", "movies", "music"],
  });
  const settings = createSettingsService(db, [
    ...APP_SETTINGS,
    ...MEDIA_SERVER_SETTINGS,
    ...NOTIFICATION_SETTINGS,
    ...registry.settings,
  ]);
  const bus = createEventBus();
  const { publish } = bus;
  const notifier = createNotifier({ settings, logger, gatherMs: 0, retryAfterMs: [] });
  connectNotifications({ db, logger, bus, notifier });
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    publish,
    books: createBookImporter({ db, books: createBooksRepository(db), covers: options.bookCovers }),
  });
  const downloadsService = createDownloadService({
    db,
    importPipeline,
    downloads,
    library,
    releases,
    settings,
    logger,
    publish,
    timeouts: options.timeouts,
  });
  const context = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    downloadsService,
    grabDecision: testGrabDecision(db),
    config: loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } }),
    metadata: options.metadata ?? createTmdbClient({ db, settings, logger }),
    indexers: createIndexerRegistry(db, logger, settings),
    importPipeline,
    seenReleases: createSeenReleases(db),
    musicbrainz: options.musicbrainz,
    bookSources: options.bookSources,
    bookCovers: options.bookCovers,
  };

  const requestSources = createRequestSources(registry.modules, context);
  const requests = createRequests({ db, settings, sources: requestSources });
  connectMemberNotifications({ db, settings, logger, bus, requests, notifier, webPush: options.webPush });
  const app = createApp({ db, logger, version: "0.1.0", publicDir: options.publicDir });
  if (options.auth === true) {
    await requireSignIn({ app, db, databasePath, logger, settings });
  }
  app.use(
    withShellRoutes(app, {
      version: "0.1.0",
      db,
      logger,
      settings,
      downloadsService,
      metadata: context.metadata,
      nav: registry.nav,
      modules: registry.modules,
      jobs: options.jobs,
      mediaServers: options.mediaServers,
      search: context,
      refreshItem: createItemRefresh(registry.modules, context),
      scanners: createScanners(registry.modules, context),
      requestSources,
      publish,
      notifier,
      publicDir: options.publicDir,
      webPush: options.webPush,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(manifest.routes(context));
  }

  function insert(table: string, row: Record<string, string | number | null>): number {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    return Number(db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  let added = 0;
  function addItem(
    kind: { readonly module: string; readonly type: string },
    item: { readonly title: string; readonly monitor?: boolean },
  ): number {
    added += 1;
    return insert("items", {
      ...kind,
      title: item.title,
      sort_title: item.title.toLowerCase(),
      year: 2020,
      overview: "",
      provider: "tmdb",
      provider_id: `item-${String(added)}`,
      folder_path: `/media/${kind.module}/${String(added)}`,
      status: "missing",
      monitor: item.monitor === false ? 0 : 1,
      created_at: PAST,
      updated_at: PAST,
    });
  }

  function addSeries(title = "Show", monitor = true): number {
    const id = addItem({ module: "tv", type: "series" }, { title, monitor });
    insert("series", { item_id: id, network: "", status: "" });
    return id;
  }

  function addSeason(seriesId: number, number: number): number {
    return insert("seasons", {
      series_id: seriesId,
      season_number: number,
      title: number === 0 ? "Specials" : `Season ${String(number)}`,
      monitored: 1,
    });
  }

  function addEpisode(
    place: { readonly seriesId: number; readonly seasonId: number; readonly number: number },
    details: {
      readonly title?: string;
      readonly airDate?: string | null;
      readonly absolute?: number;
      readonly monitored?: boolean;
    } = {},
  ): number {
    return insert("episodes", {
      series_id: place.seriesId,
      season_id: place.seasonId,
      episode_number: place.number,
      absolute_number: details.absolute ?? null,
      title: details.title ?? `Episode ${String(place.number)}`,
      air_date: details.airDate === undefined ? PAST : details.airDate,
      monitored: details.monitored === false ? 0 : 1,
    });
  }

  function addFile(
    itemId: number,
    name: string,
    details: { readonly episodes?: readonly number[]; readonly path?: string } = {},
  ): number {
    const id = insert("media_files", {
      item_id: itemId,
      path: details.path ?? `/media/files/${String(itemId)}/${name}`,
      relative_path: name,
      size: 1_500_000_000,
      quality: "1080p WEB-DL",
      imported_at: PAST,
    });
    for (const episodeId of details.episodes ?? []) {
      insert("episode_files", { media_file_id: id, episode_id: episodeId });
    }
    return id;
  }

  function addMovie(title: string, releaseDate: string | null = PAST, monitor = true): number {
    const id = addItem({ module: "movies", type: "movie" }, { title, monitor });
    insert("movies", { item_id: id, release_date: releaseDate, runtime: 100 });
    return id;
  }

  function addAlbum(title: string, releaseDate: string | null = PAST, monitor = true): number {
    const artistId = insert("artists", {
      provider: "musicbrainz",
      provider_id: `artist-${String(added)}`,
      name: "Artist",
      sort_name: "artist",
      created_at: PAST,
    });
    const id = addItem({ module: "music", type: "album" }, { title, monitor });
    insert("albums", {
      item_id: id,
      artist_id: artistId,
      artist_credit: "Artist",
      release_date: releaseDate,
    });
    return id;
  }

  async function get(path: string, headers: Record<string, string> = {}): Promise<Page> {
    const response = await app.handle(new Request(`http://localhost${path}`, { headers }));
    return { status: response.status, html: await response.text(), response };
  }

  async function post(
    path: string,
    form: readonly (readonly [string, string])[] = [],
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const body = new URLSearchParams();
    for (const [key, value] of form) {
      body.append(key, value);
    }
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      }),
    );
    return response;
  }

  return {
    ...context,
    app,
    insert,
    addSeries,
    addSeason,
    addEpisode,
    addMovie,
    addAlbum,
    addFile,
    get,
    post,
    notifier,
    publish,
    close(): void {
      notifier.stop();
      database.close();
    },
  };
}

/** The flash message a redirect carries. */
export function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.get("set-cookie") ?? "");
}

/** The undo address of the flash a redirect carries. */
export function undoPath(response: Response): string {
  return /\/undo\/[\w-]+/u.exec(flashOf(response))?.[0] ?? "";
}
