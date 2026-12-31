import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import path from "node:path";
import { createLogger, loadConfig, runMigrations } from "../../src/core";
import { createAuthService } from "../../src/core/auth/auth";
import { createCevarrApp } from "../../src/create-app";
import type { CevarrApp } from "../../src/create-app";
import { ALL_MODULES } from "../../src/modules";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

/** Every route that answers a member with something else than 403. */
const OPEN_TO_MEMBERS = [
  "GET /",
  "GET /account",
  "GET /books/covers/:coverId",
  "GET /css/*",
  "GET /favicon.ico",
  "GET /health",
  "GET /img/*",
  "GET /js/*",
  "GET /login",
  "GET /music/covers/:groupId",
  "GET /posters/:size/:file",
  "GET /requests",
  "GET /requests/search",
  "GET /setup",
  "GET /sw.js",
  "POST /account/logout",
  "POST /account/notifications",
  "POST /account/notifications/test",
  "POST /account/password",
  "POST /account/push",
  "POST /account/push/remove",
  "POST /account/push/test",
  "POST /login",
  "POST /logout",
  "POST /requests",
  "POST /requests/withdraw",
  "POST /setup",
];

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface Booted {
  readonly app: CevarrApp["app"];
  readonly db: Database;
  /** Sends a request as the member, or as the admin. */
  readonly send: (
    route: string,
    options?: { readonly as?: "admin"; readonly form?: Readonly<Record<string, string>> },
  ) => Promise<Response>;
}

/** The whole app with every module, one admin and one member. */
/** A session does not count there, whoever holds it: only the key does. */
const OPENED_BY_KEY: readonly string[] = ["GET /api/v1/*", "GET /calendar.ics"];

async function boot(): Promise<Booted> {
  const { db, directory, close } = createTestDatabase("cevarr-member-access-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());
  const moduleIds = ALL_MODULES.map(({ id }) => id);
  const { app, mediaServers, scheduler } = createCevarrApp({
    config: loadConfig({ env: { CEVARR_MODULES: moduleIds.join(","), CEVARR_DATA_DIR: directory }, moduleIds }),
    logger: createLogger({ level: "error", sink: discardLogLine }),
    db,
    version: "0.0.0",
    publicDir: path.join(import.meta.dir, "../../public"),
  });
  cleanups.push(async () => {
    mediaServers.stop();
    await scheduler.stop();
  });

  const auth = createAuthService();
  const admin = await auth.createAdmin(db, "admin", "correct-horse");
  db.run(
    `INSERT INTO users (id, username, password_hash, created_at)
     SELECT 'member', 'sam', password_hash, created_at FROM users`,
  );
  const member = auth.createSession(db, "member");
  return {
    app,
    db,
    send: async (route, { as, form } = {}) => {
      const [method = "", url = ""] = route.split(" ");
      const { sessionId, csrfToken } = as === "admin" ? admin : member;
      return app.handle(
        new Request(`http://localhost${url}`, {
          method,
          headers: { cookie: `cevarr_session=${sessionId}; cevarr_csrf=${csrfToken}` },
          body: method === "GET" ? undefined : new URLSearchParams({ ...form, csrf_token: csrfToken }),
        }),
      );
    },
  };
}

test("a member reaches the listed routes and no other", async () => {
  const { app, send } = await boot();
  const routes = [...new Set(app.routes.map(({ method, path: route }) => `${method} ${route}`))];
  expect(routes.length).toBeGreaterThan(100);

  // Signing out would refuse every later request for another reason.
  const closed = routes.filter((route) => !OPEN_TO_MEMBERS.includes(route) && !OPENED_BY_KEY.includes(route));
  const answers = await Promise.all(
    closed.map(async (route) => {
      const response = await send(route.replaceAll(/:\w+\??/gu, "1"));
      return { route, status: response.status };
    }),
  );

  expect(answers.filter(({ status }) => status !== 403)).toEqual([]);
  const byKey = await Promise.all(OPENED_BY_KEY.map(async (route) => send(route)));
  expect(byKey.map(({ status }) => status)).toEqual([401, 401]);
  expect(OPEN_TO_MEMBERS.filter((route) => route !== "GET /" && !routes.includes(route))).toEqual([]);
});

test.each([
  "GET /css/../settings",
  "GET //settings",
  "GET /account/",
  "GET /Settings",
  "HEAD /settings",
  "GET /nothing",
  "GET /posters/w92/../../settings",
  "GET /books/covers/1/remove",
  "POST /posters/w92/a.jpg",
])("%s is no way around", async (route) => {
  const { send } = await boot();
  const response = await send(route);
  expect(response.status).toBe(403);
});

test("a member lands on the requests, and no page leads anywhere closed", async () => {
  const { send } = await boot();

  const start = await send("GET /");
  expect(start.status).toBe(303);
  expect(start.headers.get("location")).toBe("/requests");

  const pages = await Promise.all(
    ["GET /account", "GET /requests"].map(async (route) => {
      const response = await send(route);
      expect(response.status).toBe(200);
      return response.text();
    }),
  );
  const targets = [...pages.join("").matchAll(/(?:href|action)="(?<url>\/[^"]*)"/gu)].map(
    ({ groups }) => groups?.url ?? "",
  );
  expect([...new Set(targets)].toSorted()).toEqual([
    "/",
    "/account",
    "/account/logout",
    "/account/password",
    "/css/app.css",
    "/favicon.ico",
    "/img/apple-touch-icon.png",
    "/img/icon.svg",
    "/img/site.webmanifest",
    "/logout",
    "/requests",
    "/requests/search",
  ]);
});

function passwordForm(current: string, next: string): Readonly<Record<string, string>> {
  return { currentPassword: current, newPassword: next, repeatPassword: next };
}

test("a member changes the own password on the own page", async () => {
  const { send } = await boot();

  const wrong = await send("POST /account/password", { form: passwordForm("wrong-horse", "new-battery") });
  const html = await wrong.text();
  expect(wrong.status).toBe(400);
  expect(html).toContain("The current password is wrong.");
  expect(html).not.toContain('href="/settings"');

  const changed = await send("POST /account/password", { form: passwordForm("correct-horse", "new-battery") });
  expect(changed.status).toBe(303);
  expect(changed.headers.get("location")).toBe("/account");
  // The admin keeps the session and the old password.
  const settings = await send("GET /settings", { as: "admin" });
  expect(settings.status).toBe(200);
});

test("the admin finds the account in the settings", async () => {
  const { send } = await boot();
  const response = await send("GET /account", { as: "admin" });
  expect(response.headers.get("location")).toBe("/settings?section=account");
});

test("an account from before roles becomes an admin", () => {
  const { db, close } = createTestDatabase("cevarr-member-access-");
  cleanups.push(close);
  const migrations = loadCoreMigrations();
  runMigrations(
    db,
    migrations.filter(({ version }) => version < 36),
  );
  db.run("INSERT INTO users (id, username, password_hash, created_at) VALUES ('u', 'sam', '', '')");

  runMigrations(db, migrations);

  expect(db.query("SELECT username, role FROM users").all()).toEqual([{ username: "sam", role: "admin" }]);
});
