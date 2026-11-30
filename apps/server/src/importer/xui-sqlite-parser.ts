import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  LegacySubscriptionConfig,
  StreamSecurity,
  StreamSecuritySchema,
  StreamTransport,
  StreamTransportSchema,
  V2RayClient,
  V2RayInbound,
  V2RayInboundSchema,
  V2RayProtocol,
  V2RayProtocolSchema,
  XuiSchemaVersion,
} from '@foxrouter/shared';

const SQLITE_MAGIC_HEADER = 'SQLite format 3\0';

export class InvalidXuiDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidXuiDatabaseError';
  }
}

export interface ExtractedTlsCertRef {
  inboundId: number;
  inboundRemark: string;
  sni: string;
  certificateFilePath: string;
  keyFilePath: string;
}

export interface ParsedXuiDatabase {
  schemaVersion: XuiSchemaVersion;
  fileSizeBytes: number;
  tables: string[];
  inbounds: V2RayInbound[];
  tlsCertRefs: ExtractedTlsCertRef[];
  subscriptionConfig: LegacySubscriptionConfig;
  clientHwidsCount: number;
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeProtocol(raw: unknown): V2RayProtocol {
  const s = String(raw ?? 'vless').toLowerCase().trim();
  const aliasMap: Record<string, V2RayProtocol> = {
    hysteria2: 'hysteria',
    hy2: 'hysteria',
    ss: 'shadowsocks',
    socks: 'mixed',
    dokodemo: 'tunnel',
    'dokodemo-door': 'tunnel',
  };
  const candidate = aliasMap[s] ?? s;
  const res = V2RayProtocolSchema.safeParse(candidate);
  return res.success ? res.data : 'vless';
}

function normalizeTransport(raw: unknown): StreamTransport {
  const s = String(raw ?? 'tcp').toLowerCase().trim();
  const aliasMap: Record<string, StreamTransport> = {
    splithttp: 'xhttp',
    http: 'tcp',
    h2: 'tcp',
  };
  const candidate = aliasMap[s] ?? s;
  const res = StreamTransportSchema.safeParse(candidate);
  return res.success ? res.data : 'tcp';
}

function normalizeSecurity(raw: unknown): StreamSecurity {
  const s = String(raw ?? 'none').toLowerCase().trim();
  const aliasMap: Record<string, StreamSecurity> = {
    xtls: 'tls',
  };
  const candidate = aliasMap[s] ?? s;
  const res = StreamSecuritySchema.safeParse(candidate);
  return res.success ? res.data : 'none';
}

/**
 * Sandboxed read-only parser for uploaded `3x-ui` SQLite databases (`x-ui.db`),
 * supporting both v2.x (`inbounds.settings.clients` + `client_traffics`) and
 * v3.x (`client_records` + `client_inbounds` + `client_traffics` + `client_hwids`).
 */
export function parseXuiSqliteBuffer(
  sqliteBuffer: Buffer,
  _sourceFilename = 'x-ui.db',
): ParsedXuiDatabase {
  if (sqliteBuffer.length < 100) {
    throw new InvalidXuiDatabaseError('Uploaded file is too small to be a valid SQLite database');
  }

  const headerStr = sqliteBuffer.subarray(0, 16).toString('latin1');
  if (headerStr !== SQLITE_MAGIC_HEADER) {
    throw new InvalidXuiDatabaseError(
      'Invalid SQLite file header: expected "SQLite format 3\\0" (not an x-ui.db SQLite file)',
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-xui-inspect-'));
  const tmpDbPath = path.join(tmpDir, 'inspect-x-ui.db');
  fs.writeFileSync(tmpDbPath, sqliteBuffer, { mode: 0o600 });

  let db: Database.Database | null = null;
  try {
    db = new Database(tmpDbPath, { readonly: true, fileMustExist: true });

    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tables = tableRows.map((t) => t.name);
    const tableSet = new Set(tables);

    if (!tableSet.has('inbounds')) {
      throw new InvalidXuiDatabaseError(
        'SQLite database is missing required 3x-ui "inbounds" table',
      );
    }

    const isV3 = tableSet.has('client_records') || tableSet.has('client_inbounds');
    const schemaVersion: XuiSchemaVersion = isV3 ? 'v3' : 'v2';

    // 1. Load `client_traffics` indexed by `${inbound_id}:${email}` and fallback by `email`
    interface TrafficRow {
      inbound_id: number;
      enable: number;
      email: string;
      up: number;
      down: number;
      expiry_time: number;
      total: number;
      reset: number;
    }
    const trafficByInboundEmail = new Map<string, TrafficRow>();
    const trafficByEmail = new Map<string, TrafficRow>();

    if (tableSet.has('client_traffics')) {
      const tRows = db.prepare('SELECT * FROM client_traffics').all() as Array<
        Record<string, unknown>
      >;
      for (const r of tRows) {
        const row: TrafficRow = {
          inbound_id: Number(r.inbound_id ?? 0),
          enable: r.enable === undefined ? 1 : Number(r.enable),
          email: String(r.email ?? ''),
          up: Number(r.up ?? 0),
          down: Number(r.down ?? 0),
          expiry_time: Number(r.expiry_time ?? 0),
          total: Number(r.total ?? 0),
          reset: Number(r.reset ?? 0),
        };
        if (row.email) {
          trafficByInboundEmail.set(`${row.inbound_id}:${row.email}`, row);
          trafficByEmail.set(row.email, row);
        }
      }
    }

    // 2. Load v3 normalized `client_records` + `client_inbounds` if present
    interface NormalizedV3Client {
      id: string;
      email: string;
      password: string;
      flow: string;
      subId: string;
      tgId: string;
      limitIp: number;
      totalGB: number;
      expiryTime: number;
      enable: boolean;
      reset: number;
    }
    const v3ClientsByInbound = new Map<number, NormalizedV3Client[]>();

    if (tableSet.has('client_records') && tableSet.has('client_inbounds')) {
      const records = db.prepare('SELECT * FROM client_records').all() as Array<
        Record<string, unknown>
      >;
      const recordById = new Map<string, NormalizedV3Client>();
      const recordByEmail = new Map<string, NormalizedV3Client>();

      for (const rec of records) {
        const cid = String(rec.id ?? rec.uuid ?? rec.password ?? randomUUID());
        const email = String(rec.email ?? `client-${cid.slice(0, 6)}`);
        const norm: NormalizedV3Client = {
          id: cid,
          email,
          password: String(rec.password ?? rec.secret ?? cid),
          flow: String(rec.flow ?? ''),
          subId: String(rec.sub_id ?? rec.subId ?? email),
          tgId: String(rec.tg_id ?? rec.tgId ?? ''),
          limitIp: Number(rec.limit_ip ?? rec.limitIp ?? 0),
          totalGB: Number(rec.total_gb ?? rec.total ?? 0),
          expiryTime: Number(rec.expiry_time ?? 0),
          enable: rec.enable === undefined ? true : Boolean(Number(rec.enable)),
          reset: Number(rec.reset ?? 0),
        };
        recordById.set(String(rec.id ?? cid), norm);
        recordByEmail.set(email, norm);
      }

      const mappings = db.prepare('SELECT * FROM client_inbounds').all() as Array<
        Record<string, unknown>
      >;
      for (const m of mappings) {
        const inbId = Number(m.inbound_id ?? 0);
        const recKey = String(m.client_id ?? m.client_email ?? '');
        const found = recordById.get(recKey) ?? recordByEmail.get(recKey);
        if (inbId > 0 && found) {
          const list = v3ClientsByInbound.get(inbId) ?? [];
          list.push({
            ...found,
            flow: m.flow ? String(m.flow) : found.flow,
          });
          v3ClientsByInbound.set(inbId, list);
        }
      }
    }

    let clientHwidsCount = 0;
    if (tableSet.has('client_hwids')) {
      const cntRow = db.prepare('SELECT COUNT(*) as cnt FROM client_hwids').get() as
        | { cnt: number }
        | undefined;
      clientHwidsCount = Number(cntRow?.cnt ?? 0);
    }

    // 3. Parse every row in `inbounds`
    const inboundRows = db
      .prepare('SELECT * FROM inbounds ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;

    const parsedInbounds: V2RayInbound[] = [];
    const tlsCertRefs: ExtractedTlsCertRef[] = [];

    for (const row of inboundRows) {
      const sourceId = Number(row.id ?? 1);
      const protocol = normalizeProtocol(row.protocol);
      const port = Math.min(65535, Math.max(1, Number(row.port ?? 443)));
      const remark = String(row.remark || `Migrated-${protocol.toUpperCase()}-${port}`);
      const tag = String(row.tag || `inbound-${port}`);
      const listen = String(row.listen || '0.0.0.0');
      const enable = row.enable === undefined ? true : Boolean(Number(row.enable));

      const rawSettingsStr = typeof row.settings === 'string' ? row.settings : '{}';
      const rawStreamStr = typeof row.stream_settings === 'string'
        ? row.stream_settings
        : typeof row.streamSettings === 'string'
          ? row.streamSettings
          : '{}';
      const rawSniffingStr = typeof row.sniffing === 'string'
        ? row.sniffing
        : '{"enabled":true,"destOverride":["http","tls","quic","fakedns"]}';

      const settingsObj = safeJsonParse(rawSettingsStr);
      const streamObj = safeJsonParse(rawStreamStr);

      const transport = normalizeTransport(streamObj.network);
      const security = normalizeSecurity(streamObj.security);

      const wsSettings = safeJsonParse(JSON.stringify(streamObj.wsSettings ?? {}));
      const xhttpSettings = safeJsonParse(
        JSON.stringify(streamObj.xhttpSettings ?? streamObj.splithttpSettings ?? {}),
      );
      const httpupgradeSettings = safeJsonParse(
        JSON.stringify(streamObj.httpupgradeSettings ?? {}),
      );
      const grpcSettings = safeJsonParse(JSON.stringify(streamObj.grpcSettings ?? {}));
      const tlsSettings = safeJsonParse(JSON.stringify(streamObj.tlsSettings ?? {}));
      const realitySettings = safeJsonParse(JSON.stringify(streamObj.realitySettings ?? {}));
      const realityInner = safeJsonParse(JSON.stringify(realitySettings.settings ?? {}));

      const pathVal = String(
        wsSettings.path ?? xhttpSettings.path ?? httpupgradeSettings.path ?? '/',
      );
      const serviceName = String(grpcSettings.serviceName ?? '');
      const serverNames = Array.isArray(realitySettings.serverNames)
        ? (realitySettings.serverNames as unknown[]).map(String)
        : [];
      const shortIds = Array.isArray(realitySettings.shortIds)
        ? (realitySettings.shortIds as unknown[]).map(String)
        : [];

      const sni = String(tlsSettings.serverName ?? serverNames[0] ?? '');
      const realityPublicKey = String(
        realityInner.publicKey ?? realitySettings.publicKey ?? '',
      );
      const realityShortId = String(shortIds[0] ?? '');
      const realityDest = String(realitySettings.dest ?? realitySettings.target ?? '');

      // Extract TLS certificate file references if present
      if (security === 'tls' && Array.isArray(tlsSettings.certificates)) {
        for (const certEntry of tlsSettings.certificates as Array<Record<string, unknown>>) {
          const certPath = String(certEntry.certificateFile ?? '');
          const keyPath = String(certEntry.keyFile ?? '');
          if (certPath || keyPath) {
            tlsCertRefs.push({
              inboundId: sourceId,
              inboundRemark: remark,
              sni: sni || String(certEntry.ocspStapling ?? ''),
              certificateFilePath: certPath,
              keyFilePath: keyPath,
            });
          }
        }
      }

      // Reconcile clients from JSON settings.clients[], WireGuard peers[], or v3 client_records
      const reconciledClients = new Map<string, V2RayClient>();

      const jsonClients: Array<Record<string, unknown>> = Array.isArray(settingsObj.clients)
        ? (settingsObj.clients as Array<Record<string, unknown>>)
        : Array.isArray(settingsObj.peers)
          ? (settingsObj.peers as Array<Record<string, unknown>>)
          : [];

      for (const jc of jsonClients) {
        const email = String(
          jc.email ?? jc.name ?? `peer-${randomUUID().slice(0, 8)}`,
        );
        const clientId = String(
          jc.id ?? jc.password ?? jc.privateKey ?? jc.publicKey ?? randomUUID(),
        );
        const secret = String(
          jc.password ?? jc.id ?? jc.privateKey ?? jc.secret ?? clientId,
        );
        const tr =
          trafficByInboundEmail.get(`${sourceId}:${email}`) ?? trafficByEmail.get(email);

        reconciledClients.set(email, {
          id: clientId,
          inboundId: sourceId,
          email,
          secret,
          flow: String(jc.flow ?? ''),
          subId: String(jc.subId ?? jc.sub_id ?? email),
          tgId: String(jc.tgId ?? jc.tg_id ?? ''),
          upBytes: tr ? tr.up : 0,
          downBytes: tr ? tr.down : 0,
          totalBytes: Number(jc.totalGB ?? jc.total ?? tr?.total ?? 0),
          expiryTime: Number(jc.expiryTime ?? tr?.expiry_time ?? 0),
          limitIp: Number(jc.limitIp ?? 0),
          resetDays: Number(jc.reset ?? tr?.reset ?? 0),
          enable:
            (jc.enable === undefined ? true : Boolean(jc.enable)) &&
            (tr ? Boolean(tr.enable) : true),
          online: false,
        });
      }

      // Merge v3 normalized `client_inbounds` -> `client_records` entries
      const v3List = v3ClientsByInbound.get(sourceId) ?? [];
      for (const vc of v3List) {
        if (reconciledClients.has(vc.email)) continue;
        const tr =
          trafficByInboundEmail.get(`${sourceId}:${vc.email}`) ??
          trafficByEmail.get(vc.email);

        reconciledClients.set(vc.email, {
          id: vc.id,
          inboundId: sourceId,
          email: vc.email,
          secret: vc.password || vc.id,
          flow: vc.flow,
          subId: vc.subId,
          tgId: vc.tgId,
          upBytes: tr ? tr.up : 0,
          downBytes: tr ? tr.down : 0,
          totalBytes: vc.totalGB || (tr?.total ?? 0),
          expiryTime: vc.expiryTime || (tr?.expiry_time ?? 0),
          limitIp: vc.limitIp,
          resetDays: vc.reset || (tr?.reset ?? 0),
          enable: vc.enable && (tr ? Boolean(tr.enable) : true),
          online: false,
        });
      }

      // Protocol-level single-secret fallback (e.g. legacy Shadowsocks or MTProto without clients[])
      if (reconciledClients.size === 0 && (protocol === 'shadowsocks' || protocol === 'mtproto')) {
        const singleSecret = String(settingsObj.password ?? settingsObj.secret ?? '');
        if (singleSecret) {
          reconciledClients.set(`${tag}-default`, {
            id: singleSecret,
            inboundId: sourceId,
            email: `${tag}-default`,
            secret: singleSecret,
            flow: '',
            subId: `${tag}-sub`,
            tgId: '',
            upBytes: Number(row.up ?? 0),
            downBytes: Number(row.down ?? 0),
            totalBytes: Number(row.total ?? 0),
            expiryTime: Number(row.expiry_time ?? 0),
            limitIp: 0,
            resetDays: 0,
            enable,
            online: false,
          });
        }
      }

      const clientsList = Array.from(reconciledClients.values());

      // Ensure rawSettingsJson contains reconciled clients if it came purely from v3 normalized tables
      let effectiveSettingsJson = rawSettingsStr;
      if (jsonClients.length === 0 && clientsList.length > 0 && protocol !== 'wireguard') {
        effectiveSettingsJson = JSON.stringify({
          ...settingsObj,
          clients: clientsList.map((c) => ({
            id: c.id,
            password: c.secret,
            email: c.email,
            flow: c.flow,
            subId: c.subId,
            totalGB: c.totalBytes,
            expiryTime: c.expiryTime,
            limitIp: c.limitIp,
            enable: c.enable,
          })),
        });
      }

      parsedInbounds.push(
        V2RayInboundSchema.parse({
          id: sourceId,
          remark,
          tag,
          enable,
          listen,
          port,
          protocol,
          transport,
          security,
          path: pathVal,
          serviceName,
          sni,
          realityPublicKey,
          realityShortId,
          realityDest,
          targetPoolId: 'pool-default',
          cloudflareExposure: 'off',
          cloudflareHostname: '',
          upBytes: Number(row.up ?? 0),
          downBytes: Number(row.down ?? 0),
          totalBytes: Number(row.total ?? 0),
          expiryTime: Number(row.expiry_time ?? row.expiryTime ?? 0),
          clients: clientsList,
          rawSettingsJson: effectiveSettingsJson,
          rawStreamSettingsJson: rawStreamStr,
          rawSniffingJson: rawSniffingStr,
        }),
      );
    }

    // 4. Extract legacy subscription settings from `settings` table
    const settingsMap = new Map<string, string>();
    if (tableSet.has('settings')) {
      const sRows = db.prepare('SELECT key, value FROM settings').all() as Array<{
        key: string;
        value: string;
      }>;
      for (const s of sRows) {
        settingsMap.set(String(s.key), String(s.value ?? ''));
      }
    }

    const rawSubPort = Number(settingsMap.get('subPort') ?? 0);
    const subscriptionConfig: LegacySubscriptionConfig = {
      subEnable: settingsMap.get('subEnable') === 'true' || settingsMap.get('subEnable') === '1',
      subPort: rawSubPort > 0 ? rawSubPort : null,
      subPath: settingsMap.get('subPath') || '/sub/',
      subJsonPath: settingsMap.get('subJsonPath') || '/json/',
      subDomain: settingsMap.get('subDomain') || '',
      subEncrypt: settingsMap.get('subEncrypt') === 'true',
    };

    return {
      schemaVersion,
      fileSizeBytes: sqliteBuffer.length,
      tables,
      inbounds: parsedInbounds,
      tlsCertRefs,
      subscriptionConfig,
      clientHwidsCount,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
