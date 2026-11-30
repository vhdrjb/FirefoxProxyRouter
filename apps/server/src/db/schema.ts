import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const adminUsers = sqliteTable('admin_users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  mustChangePassword: integer('must_change_password', { mode: 'boolean' })
    .notNull()
    .default(false),
  createdAt: text('created_at').notNull(),
  lastLoginAt: text('last_login_at'),
});

export const adminSessions = sqliteTable('admin_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => adminUsers.id, { onDelete: 'cascade' }),
  sessionTokenHash: text('session_token_hash').notNull().unique(),
  userAgent: text('user_agent').notNull().default(''),
  ipAddress: text('ip_address').notNull().default(''),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
});

export const systemSettings = sqliteTable('system_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const proxyPools = sqliteTable('proxy_pools', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  listenHost: text('listen_host').notNull().default('127.0.0.1'),
  listenPort: integer('listen_port').notNull().unique(),
  socksUsername: text('socks_username').notNull(),
  encryptedSocksPassword: text('encrypted_socks_password').notNull(),
  countryPin: text('country_pin').notNull().default(''),
  serverPin: text('server_pin').notNull().default(''),
  transport: text('transport').notNull().default('h2'),
  ipVersion: text('ip_version').notNull().default('auto'),
  activeAccountId: text('active_account_id'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const firefoxAccountsMeta = sqliteTable('firefox_accounts_meta', {
  accountId: text('account_id').primaryKey(),
  email: text('email').notNull(),
  poolId: text('pool_id')
    .notNull()
    .references(() => proxyPools.id, { onDelete: 'restrict' })
    .default('pool-default'),
  priority: integer('priority').notNull().default(0),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  notes: text('notes').notNull().default(''),
  tagsJson: text('tags_json').notNull().default('[]'),
  lastObservedUsedBytes: integer('last_observed_used_bytes').notNull().default(0),
  lastObservedLimitBytes: integer('last_observed_limit_bytes').notNull().default(53687091200),
  resetAt: text('reset_at'),
  cooldownUntil: text('cooldown_until'),
  updatedAt: text('updated_at').notNull(),
});

export const switchEvents = sqliteTable('switch_events', {
  id: text('id').primaryKey(),
  timestamp: text('timestamp').notNull(),
  poolId: text('pool_id').notNull(),
  fromAccountId: text('from_account_id'),
  fromEmail: text('from_email'),
  toAccountId: text('to_account_id').notNull(),
  toEmail: text('to_email').notNull(),
  reason: text('reason').notNull(),
  activeQuotaPercent: real('active_quota_percent').notNull(),
  switchDurationMs: real('switch_duration_ms').notNull().default(0),
});

export const trafficRollups5m = sqliteTable('traffic_rollups_5m', {
  timestampBucket: text('timestamp_bucket').primaryKey(),
  firefoxUpBytes: integer('firefox_up_bytes').notNull().default(0),
  firefoxDownBytes: integer('firefox_down_bytes').notNull().default(0),
  v2rayUpBytes: integer('v2ray_up_bytes').notNull().default(0),
  v2rayDownBytes: integer('v2ray_down_bytes').notNull().default(0),
  activeConnectionsPeak: integer('active_connections_peak').notNull().default(0),
});

export const trafficRollupsHourly = sqliteTable('traffic_rollups_hourly', {
  timestampBucket: text('timestamp_bucket').primaryKey(),
  firefoxUpBytes: integer('firefox_up_bytes').notNull().default(0),
  firefoxDownBytes: integer('firefox_down_bytes').notNull().default(0),
  v2rayUpBytes: integer('v2ray_up_bytes').notNull().default(0),
  v2rayDownBytes: integer('v2ray_down_bytes').notNull().default(0),
  activeConnectionsPeak: integer('active_connections_peak').notNull().default(0),
});

export const bulkAccountQueue = sqliteTable('bulk_account_queue', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  encryptedPassword: text('encrypted_password').notNull(),
  poolId: text('pool_id').notNull().default('pool-default'),
  status: text('status').notNull().default('queued'), // queued | signing_in | needs_challenge | completed | failed
  challengeType: text('challenge_type'),
  signInSessionId: text('signin_session_id'),
  errorText: text('error_text'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const cloudflareSettings = sqliteTable('cloudflare_settings', {
  id: integer('id').primaryKey(), // singleton row id = 1
  mode: text('mode').notNull().default('off'),
  rootDomain: text('root_domain').notNull().default(''),
  tunnelId: text('tunnel_id').notNull().default(''),
  tunnelName: text('tunnel_name').notNull().default('foxrouter-vps-tunnel'),
  encryptedTunnelToken: text('encrypted_tunnel_token'),
  encryptedApiToken: text('encrypted_api_token'),
  accountId: text('account_id').notNull().default(''),
  zoneId: text('zone_id').notNull().default(''),
  panelHostname: text('panel_hostname').notNull().default(''),
  subHostname: text('sub_hostname').notNull().default(''),
  cleanIpsJson: text('clean_ips_json').notNull().default('[]'),
  authenticatedOriginPulls: integer('authenticated_origin_pulls', { mode: 'boolean' })
    .notNull()
    .default(true),
  vpsIpHiddenVerified: integer('vps_ip_hidden_verified', { mode: 'boolean' })
    .notNull()
    .default(false),
  updatedAt: text('updated_at').notNull(),
});

export const cloudflareRoutes = sqliteTable('cloudflare_routes', {
  id: text('id').primaryKey(),
  serviceType: text('service_type').notNull(), // panel | subscription | v2ray_inbound
  hostname: text('hostname').notNull(),
  pathPrefix: text('path_prefix').notNull().default(''),
  localTargetUrl: text('local_target_url').notNull(),
  http2Origin: integer('http2_origin', { mode: 'boolean' }).notNull().default(false),
  inboundId: integer('inbound_id'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull(),
});

export const migrationRuns = sqliteTable('migration_runs', {
  id: text('id').primaryKey(),
  importedAt: text('imported_at').notNull(),
  sourceFilename: text('source_filename').notNull(),
  detectedSchemaVersion: text('detected_schema_version').notNull(),
  mode: text('mode').notNull(), // mirror | merge
  inboundsImported: integer('inbounds_imported').notNull().default(0),
  clientsImported: integer('clients_imported').notNull().default(0),
  backupSnapshotPath: text('backup_snapshot_path').notNull(),
});
