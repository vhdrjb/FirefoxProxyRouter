import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { count, eq } from 'drizzle-orm';
import { BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import {
  NetworkBypassConfigSchema,
  NonWebPortPolicySchema,
  WiseSwitchPolicySchema,
} from '@foxrouter/shared';
import {
  encryptSecret,
  generateSecureToken,
  hashPassword,
  loadOrCreateMasterKey,
} from '../security/vault.js';
import * as schema from './schema.js';

export type FoxRouterDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseContext {
  sqlite: Database.Database;
  db: FoxRouterDb;
  masterKey: Buffer;
  dataDir: string;
  dbFilePath: string;
  close: () => void;
}

const SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS admin_users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proxy_pools (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  listen_host TEXT NOT NULL DEFAULT '127.0.0.1',
  listen_port INTEGER NOT NULL UNIQUE,
  socks_username TEXT NOT NULL,
  encrypted_socks_password TEXT NOT NULL,
  country_pin TEXT NOT NULL DEFAULT '',
  server_pin TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL DEFAULT 'h2',
  ip_version TEXT NOT NULL DEFAULT 'auto',
  active_account_id TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS firefox_accounts_meta (
  account_id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  pool_id TEXT NOT NULL DEFAULT 'pool-default' REFERENCES proxy_pools(id) ON DELETE RESTRICT,
  priority INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  last_observed_used_bytes INTEGER NOT NULL DEFAULT 0,
  last_observed_limit_bytes INTEGER NOT NULL DEFAULT 53687091200,
  reset_at TEXT,
  cooldown_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_firefox_accounts_pool_priority ON firefox_accounts_meta(pool_id, priority);

CREATE TABLE IF NOT EXISTS switch_events (
  id TEXT PRIMARY KEY NOT NULL,
  timestamp TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  from_account_id TEXT,
  from_email TEXT,
  to_account_id TEXT NOT NULL,
  to_email TEXT NOT NULL,
  reason TEXT NOT NULL,
  active_quota_percent REAL NOT NULL,
  switch_duration_ms REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_switch_events_timestamp ON switch_events(timestamp);

CREATE TABLE IF NOT EXISTS traffic_rollups_5m (
  timestamp_bucket TEXT PRIMARY KEY NOT NULL,
  firefox_up_bytes INTEGER NOT NULL DEFAULT 0,
  firefox_down_bytes INTEGER NOT NULL DEFAULT 0,
  v2ray_up_bytes INTEGER NOT NULL DEFAULT 0,
  v2ray_down_bytes INTEGER NOT NULL DEFAULT 0,
  active_connections_peak INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS traffic_rollups_hourly (
  timestamp_bucket TEXT PRIMARY KEY NOT NULL,
  firefox_up_bytes INTEGER NOT NULL DEFAULT 0,
  firefox_down_bytes INTEGER NOT NULL DEFAULT 0,
  v2ray_up_bytes INTEGER NOT NULL DEFAULT 0,
  v2ray_down_bytes INTEGER NOT NULL DEFAULT 0,
  active_connections_peak INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bulk_account_queue (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  encrypted_password TEXT NOT NULL,
  pool_id TEXT NOT NULL DEFAULT 'pool-default',
  status TEXT NOT NULL DEFAULT 'queued',
  challenge_type TEXT,
  signin_session_id TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloudflare_settings (
  id INTEGER PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL DEFAULT 'off',
  root_domain TEXT NOT NULL DEFAULT '',
  tunnel_id TEXT NOT NULL DEFAULT '',
  tunnel_name TEXT NOT NULL DEFAULT 'foxrouter-vps-tunnel',
  encrypted_tunnel_token TEXT,
  encrypted_api_token TEXT,
  account_id TEXT NOT NULL DEFAULT '',
  zone_id TEXT NOT NULL DEFAULT '',
  panel_hostname TEXT NOT NULL DEFAULT '',
  sub_hostname TEXT NOT NULL DEFAULT '',
  clean_ips_json TEXT NOT NULL DEFAULT '[]',
  authenticated_origin_pulls INTEGER NOT NULL DEFAULT 1,
  vps_ip_hidden_verified INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloudflare_routes (
  id TEXT PRIMARY KEY NOT NULL,
  service_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  path_prefix TEXT NOT NULL DEFAULT '',
  local_target_url TEXT NOT NULL,
  http2_origin INTEGER NOT NULL DEFAULT 0,
  inbound_id INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS migration_runs (
  id TEXT PRIMARY KEY NOT NULL,
  imported_at TEXT NOT NULL,
  source_filename TEXT NOT NULL,
  detected_schema_version TEXT NOT NULL,
  mode TEXT NOT NULL,
  inbounds_imported INTEGER NOT NULL DEFAULT 0,
  clients_imported INTEGER NOT NULL DEFAULT 0,
  backup_snapshot_path TEXT NOT NULL
);
`;

export interface InitDatabaseOptions {
  dataDir?: string;
  dbFilename?: string;
  masterKeyHex?: string;
}

export function createDatabaseContext(options: InitDatabaseOptions = {}): DatabaseContext {
  const dataDir =
    options.dataDir ??
    process.env.FOXROUTER_DATA_DIR ??
    path.resolve(process.cwd(), 'data');

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const masterKey = loadOrCreateMasterKey(dataDir, options.masterKeyHex);
  const dbFilePath = path.join(dataDir, options.dbFilename ?? 'foxrouter.db');

  const sqlite = new Database(dbFilePath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');

  sqlite.exec(SCHEMA_MIGRATION_SQL);

  const db = drizzle(sqlite, { schema });

  return {
    sqlite,
    db,
    masterKey,
    dataDir,
    dbFilePath,
    close: () => {
      sqlite.close();
    },
  };
}

export interface BootstrapCredentialsResult {
  adminUsername: string;
  generatedInitialPassword: string | null;
}

/**
 * Ensures first-boot singleton records exist:
 * 1. Default admin user (`admin` or FOXROUTER_ADMIN_USER)
 * 2. Default loopback SOCKS5 pool (`pool-default` on 127.0.0.1:10810)
 * 3. Default Wise-Switching, Non-Web Port, Network Bypass, and Cloudflare singleton rows
 */
export async function bootstrapDefaults(
  ctx: DatabaseContext,
): Promise<BootstrapCredentialsResult> {
  const nowIso = new Date().toISOString();

  // 1. Default Loopback Proxy Pool (127.0.0.1:10810)
  const existingDefaultPool = ctx.db
    .select()
    .from(schema.proxyPools)
    .where(eq(schema.proxyPools.id, 'pool-default'))
    .get();

  if (!existingDefaultPool) {
    const rawSocksPass = process.env.FOXROUTER_SOCKS_PASSWORD ?? generateSecureToken(24);
    ctx.db
      .insert(schema.proxyPools)
      .values({
        id: 'pool-default',
        name: 'Primary Wise-Switch Waterfall',
        listenHost: '127.0.0.1',
        listenPort: 10810,
        socksUsername: 'foxrouter',
        encryptedSocksPassword: encryptSecret(rawSocksPass, ctx.masterKey),
        countryPin: '',
        serverPin: '',
        transport: 'h2',
        ipVersion: 'auto',
        activeAccountId: null,
        isDefault: true,
        createdAt: nowIso,
      })
      .run();
  }

  // 2. Default System Policies
  const defaultSettings: Array<{ key: string; value: unknown }> = [
    { key: 'wise_switch_policy', value: WiseSwitchPolicySchema.parse({}) },
    { key: 'non_web_port_policy', value: NonWebPortPolicySchema.parse({}) },
    { key: 'network_bypass_config', value: NetworkBypassConfigSchema.parse({}) },
  ];

  for (const item of defaultSettings) {
    const existing = ctx.db
      .select()
      .from(schema.systemSettings)
      .where(eq(schema.systemSettings.key, item.key))
      .get();

    if (!existing) {
      ctx.db
        .insert(schema.systemSettings)
        .values({
          key: item.key,
          valueJson: JSON.stringify(item.value),
          updatedAt: nowIso,
        })
        .run();
    }
  }

  // 3. Default Cloudflare Singleton Row
  const cfRow = ctx.db
    .select()
    .from(schema.cloudflareSettings)
    .where(eq(schema.cloudflareSettings.id, 1))
    .get();

  if (!cfRow) {
    ctx.db
      .insert(schema.cloudflareSettings)
      .values({
        id: 1,
        mode: 'off',
        updatedAt: nowIso,
      })
      .run();
  }

  // 4. Default Admin User
  const userCountRow = ctx.db.select({ value: count() }).from(schema.adminUsers).get();
  const totalUsers = userCountRow?.value ?? 0;

  const adminUsername = process.env.FOXROUTER_ADMIN_USER ?? 'admin';
  if (totalUsers === 0) {
    const initialPassword =
      process.env.FOXROUTER_ADMIN_PASSWORD ?? generateSecureToken(12);
    const passwordHash = await hashPassword(initialPassword);

    ctx.db
      .insert(schema.adminUsers)
      .values({
        id: randomUUID(),
        username: adminUsername,
        passwordHash,
        mustChangePassword: !process.env.FOXROUTER_ADMIN_PASSWORD,
        createdAt: nowIso,
        lastLoginAt: null,
      })
      .run();

    return {
      adminUsername,
      generatedInitialPassword: initialPassword,
    };
  }

  return {
    adminUsername,
    generatedInitialPassword: null,
  };
}
