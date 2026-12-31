import type { Database } from "bun:sqlite";

/** Persistence for browser Web Push subscriptions (`web_push_devices`). */

export interface WebPushDeviceRow {
  readonly id: number;
  readonly userId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface UpsertDeviceInput {
  readonly userId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label?: string;
}

interface DeviceDbRow {
  readonly id: number;
  readonly user_id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

function mapDevice(row: DeviceDbRow): WebPushDeviceRow {
  return {
    id: row.id,
    userId: row.user_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export interface WebPushDeviceRepository {
  readonly upsertDevice: (input: UpsertDeviceInput) => WebPushDeviceRow;
  readonly findDeviceById: (id: number) => WebPushDeviceRow | null;
  readonly findDeviceByEndpoint: (endpoint: string) => WebPushDeviceRow | null;
  readonly listDevicesForUser: (userId: string) => readonly WebPushDeviceRow[];
  readonly markDeviceUsed: (id: number, at?: string) => void;
  readonly deleteDevice: (id: number) => boolean;
  readonly deleteDeviceByEndpoint: (endpoint: string) => boolean;
}

export function createWebPushDeviceRepository(db: Database): WebPushDeviceRepository {
  function findDeviceByEndpoint(endpoint: string): WebPushDeviceRow | null {
    const row = db
      .query<DeviceDbRow, [string]>("SELECT * FROM web_push_devices WHERE endpoint = ? LIMIT 1")
      .get(endpoint);
    return row === null ? null : mapDevice(row);
  }

  return {
    upsertDevice(input): WebPushDeviceRow {
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO web_push_devices (user_id, endpoint, p256dh, auth, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id = excluded.user_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           label = excluded.label,
           last_used_at = CASE WHEN user_id = excluded.user_id THEN last_used_at ELSE NULL END`,
      ).run(input.userId, input.endpoint, input.p256dh, input.auth, input.label ?? "", now);
      const saved = findDeviceByEndpoint(input.endpoint);
      if (saved === null) {
        throw new Error("Push device subscription was not saved.");
      }
      return saved;
    },

    findDeviceById(id): WebPushDeviceRow | null {
      const row = db.query<DeviceDbRow, [number]>("SELECT * FROM web_push_devices WHERE id = ? LIMIT 1").get(id);
      return row === null ? null : mapDevice(row);
    },

    findDeviceByEndpoint,

    listDevicesForUser(userId): readonly WebPushDeviceRow[] {
      return db
        .query<DeviceDbRow, [string]>("SELECT * FROM web_push_devices WHERE user_id = ? ORDER BY created_at, id")
        .all(userId)
        .map((row) => mapDevice(row));
    },

    markDeviceUsed(id, at = new Date().toISOString()): void {
      db.query("UPDATE web_push_devices SET last_used_at = ? WHERE id = ?").run(at, id);
    },

    deleteDevice(id): boolean {
      return db.query("DELETE FROM web_push_devices WHERE id = ?").run(id).changes > 0;
    },

    deleteDeviceByEndpoint(endpoint): boolean {
      return db.query("DELETE FROM web_push_devices WHERE endpoint = ?").run(endpoint).changes > 0;
    },
  };
}
