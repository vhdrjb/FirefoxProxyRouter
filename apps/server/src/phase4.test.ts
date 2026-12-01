import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createServer,
  generateClientShareLinks,
  InvalidXuiDatabaseError,
  parseXuiSqliteBuffer,
} from './index.js';

const GIB = 1024 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-phase4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Builds a realistic 3x-ui v2.x SQLite database buffer */
function buildSyntheticXuiV2DbBuffer(): Buffer {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'v2-x-ui.db');
  const db = new Database(dbPath);

  db.exec(`
    CREATE TABLE inbounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      up INTEGER,
      down INTEGER,
      total INTEGER,
      remark TEXT,
      enable INTEGER,
      expiry_time INTEGER,
      listen TEXT,
      port INTEGER,
      protocol TEXT,
      settings TEXT,
      stream_settings TEXT,
      tag TEXT,
      sniffing TEXT
    );
    CREATE TABLE client_traffics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inbound_id INTEGER,
      enable INTEGER,
      email TEXT,
      up INTEGER,
      down INTEGER,
      expiry_time INTEGER,
      total INTEGER,
      reset INTEGER
    );
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT,
      value TEXT
    );
  `);

  // Inbound 1: VLESS + REALITY on port 443
  db.prepare(
    `INSERT INTO inbounds (id, user_id, up, down, total, remark, enable, expiry_time, listen, port, protocol, settings, stream_settings, tag, sniffing)
     VALUES (?, 1, ?, ?, 0, ?, 1, 0, '0.0.0.0', 443, 'vless', ?, ?, 'inbound-443', '{"enabled":true,"destOverride":["http","tls"]}')`,
  ).run(
    1,
    1_200_000,
    8_800_000,
    'Legacy-VLESS-REALITY',
    JSON.stringify({
      clients: [
        {
          id: 'c0ffee01-1111-2222-3333-444455556666',
          email: 'user-reality@oldvps.net',
          flow: 'xtls-rprx-vision',
          subId: 'legacy-sub-alpha',
          totalGB: 100 * GIB,
          expiryTime: 1893456000000,
          enable: true,
        },
      ],
      decryption: 'none',
    }),
    JSON.stringify({
      network: 'tcp',
      security: 'reality',
      realitySettings: {
        dest: 'www.apple.com:443',
        serverNames: ['www.apple.com'],
        shortIds: ['deadbeef'],
        settings: {
          publicKey: 'REALITY_PUB_KEY_LEGACY_01',
          fingerprint: 'firefox',
        },
      },
    }),
  );

  // Inbound 2: VLESS + WS + TLS on port 8443 referencing external cert files
  db.prepare(
    `INSERT INTO inbounds (id, user_id, up, down, total, remark, enable, expiry_time, listen, port, protocol, settings, stream_settings, tag, sniffing)
     VALUES (?, 1, ?, ?, 0, ?, 1, 0, '0.0.0.0', 8443, 'vless', ?, ?, 'inbound-8443', '{"enabled":true}')`,
  ).run(
    2,
    5_000_000,
    15_000_000,
    'Legacy-VLESS-WS-TLS',
    JSON.stringify({
      clients: [
        {
          id: 'c0ffee02-aaaa-bbbb-cccc-ddddeeeeffff',
          email: 'user-ws@oldvps.net',
          subId: 'legacy-sub-alpha',
          totalGB: 100 * GIB,
          expiryTime: 1893456000000,
          enable: true,
        },
      ],
      decryption: 'none',
    }),
    JSON.stringify({
      network: 'ws',
      security: 'tls',
      wsSettings: { path: '/legacy-ws-path' },
      tlsSettings: {
        serverName: 'ws.old-domain.example',
        certificates: [
          {
            certificateFile: '/root/cert/old-domain/fullchain.pem',
            keyFile: '/root/cert/old-domain/privkey.pem',
          },
        ],
      },
    }),
  );

  db.prepare(
    `INSERT INTO client_traffics (inbound_id, enable, email, up, down, expiry_time, total, reset)
     VALUES (1, 1, 'user-reality@oldvps.net', 314159265, 2718281828, 1893456000000, ?, 0)`,
  ).run(100 * GIB);

  db.prepare(
    `INSERT INTO client_traffics (inbound_id, enable, email, up, down, expiry_time, total, reset)
     VALUES (2, 1, 'user-ws@oldvps.net', 111222333, 444555666, 1893456000000, ?, 0)`,
  ).run(100 * GIB);

  db.prepare(`INSERT INTO settings (key, value) VALUES ('subEnable', 'true')`).run();
  db.prepare(`INSERT INTO settings (key, value) VALUES ('subPath', '/legacy-sub/')`).run();
  db.prepare(`INSERT INTO settings (key, value) VALUES ('subJsonPath', '/legacy-json/')`).run();

  db.close();
  return fs.readFileSync(dbPath);
}

/** Builds a realistic 3x-ui v3.x normalized SQLite database buffer */
function buildSyntheticXuiV3DbBuffer(): Buffer {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'v3-x-ui.db');
  const db = new Database(dbPath);

  db.exec(`
    CREATE TABLE inbounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      up INTEGER,
      down INTEGER,
      total INTEGER,
      remark TEXT,
      enable INTEGER,
      expiry_time INTEGER,
      listen TEXT,
      port INTEGER,
      protocol TEXT,
      settings TEXT,
      stream_settings TEXT,
      tag TEXT,
      sniffing TEXT
    );
    CREATE TABLE client_records (
      id TEXT PRIMARY KEY,
      email TEXT,
      password TEXT,
      flow TEXT,
      sub_id TEXT,
      tg_id TEXT,
      limit_ip INTEGER,
      total_gb INTEGER,
      expiry_time INTEGER,
      enable INTEGER,
      reset INTEGER
    );
    CREATE TABLE client_inbounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT,
      inbound_id INTEGER,
      flow TEXT
    );
    CREATE TABLE client_traffics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inbound_id INTEGER,
      enable INTEGER,
      email TEXT,
      up INTEGER,
      down INTEGER,
      expiry_time INTEGER,
      total INTEGER,
      reset INTEGER
    );
    CREATE TABLE client_hwids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT,
      hwid TEXT
    );
  `);

  db.prepare(
    `INSERT INTO inbounds (id, up, down, total, remark, enable, expiry_time, listen, port, protocol, settings, stream_settings, tag, sniffing)
     VALUES (10, 0, 0, 0, 'V3-VMess-SplitHTTP', 1, 0, '0.0.0.0', 2096, 'vmess', '{}', ?, 'inbound-2096', '{"enabled":true}')`,
  ).run(
    JSON.stringify({
      network: 'splithttp',
      security: 'none',
      splithttpSettings: { path: '/v3-xhttp' },
    }),
  );

  db.prepare(
    `INSERT INTO client_records (id, email, password, flow, sub_id, tg_id, limit_ip, total_gb, expiry_time, enable, reset)
     VALUES ('99999999-8888-7777-6666-555555555555', 'v3user@modern.test', '99999999-8888-7777-6666-555555555555', '', 'v3sub99', '', 3, ?, 0, 1, 30)`,
  ).run(50 * GIB);

  db.prepare(
    `INSERT INTO client_inbounds (client_id, inbound_id, flow) VALUES ('99999999-8888-7777-6666-555555555555', 10, '')`,
  ).run();

  db.prepare(
    `INSERT INTO client_traffics (inbound_id, enable, email, up, down, expiry_time, total, reset)
     VALUES (10, 1, 'v3user@modern.test', 777000, 888000, 0, ?, 30)`,
  ).run(50 * GIB);

  db.prepare(`INSERT INTO client_hwids (email, hwid) VALUES ('v3user@modern.test', 'iphone-16-pro')`).run();

  db.close();
  return fs.readFileSync(dbPath);
}

function buildMultipartUpload(filename: string, content: Buffer): { body: Buffer; contentType: string } {
  const boundary = '----FoxRouterTestBoundary987654321';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, content, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('Phase 4 — TASK-4.1 & TASK-4.2: Zero-Reconfig 3x-ui SQLite (v2 & v3) Migration', () => {
  it('parses both v2 and v3 x-ui.db schemas accurately and rejects non-SQLite uploads cleanly', () => {
    expect(() => parseXuiSqliteBuffer(Buffer.from('not-a-sqlite-file-at-all'))).toThrow(
      InvalidXuiDatabaseError,
    );

    const v2Parsed = parseXuiSqliteBuffer(buildSyntheticXuiV2DbBuffer(), 'v2.db');
    expect(v2Parsed.schemaVersion).toBe('v2');
    expect(v2Parsed.inbounds.length).toBe(2);
    expect(v2Parsed.inbounds[0]?.realityPublicKey).toBe('REALITY_PUB_KEY_LEGACY_01');
    expect(v2Parsed.inbounds[0]?.clients[0]?.upBytes).toBe(314159265);
    expect(v2Parsed.inbounds[0]?.clients[0]?.downBytes).toBe(2718281828);
    expect(v2Parsed.subscriptionConfig.subPath).toBe('/legacy-sub/');
    expect(v2Parsed.tlsCertRefs.length).toBe(1);

    const v3Parsed = parseXuiSqliteBuffer(buildSyntheticXuiV3DbBuffer(), 'v3.db');
    expect(v3Parsed.schemaVersion).toBe('v3');
    expect(v3Parsed.inbounds.length).toBe(1);
    expect(v3Parsed.inbounds[0]?.transport).toBe('xhttp'); // splithttp normalized to xhttp
    expect(v3Parsed.inbounds[0]?.clients[0]?.id).toBe('99999999-8888-7777-6666-555555555555');
    expect(v3Parsed.inbounds[0]?.clients[0]?.subId).toBe('v3sub99');
    expect(v3Parsed.clientHwidsCount).toBe(1);
  });

  it('executes full Zero-Reconfig migration via REST API: preserves UUIDs, keys, byte counters, custom subPath, rollback snapshot & Firefox egress', async () => {
    const dataDir = makeTempDir();
    const { app, threeXUiBridge, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    const v2Buf = buildSyntheticXuiV2DbBuffer();
    const mp = buildMultipartUpload('prod-vps-x-ui.db', v2Buf);

    // 1. Upload x-ui.db for Pre-Flight Readiness Preview
    const prevRes = await app.inject({
      method: 'POST',
      url: '/api/migration/preview',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': mp.contentType,
      },
      payload: mp.body,
    });
    expect(prevRes.statusCode).toBe(200);
    const preview = prevRes.json<{
      previewId: string;
      detectedSchemaVersion: string;
      tunnelCompatibleCount: number;
      directRequiredCount: number;
      inbounds: Array<{ sourceId: number; tunnelCompatibility: string }>;
    }>();

    expect(preview.detectedSchemaVersion).toBe('v2');
    expect(preview.tunnelCompatibleCount).toBe(1); // Inbound 2 (VLESS+WS)
    expect(preview.directRequiredCount).toBe(1); // Inbound 1 (VLESS+REALITY)

    // 2. Execute Clean Mirror Migration with uploaded replacement TLS cert PEMs
    const execRes = await app.inject({
      method: 'POST',
      url: '/api/migration/execute',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        previewId: preview.previewId,
        mode: 'mirror',
        selectedInboundSourceIds: [1, 2],
        targetPoolId: 'pool-default',
        preserveSubscriptionPath: true,
        uploadedCerts: [
          {
            inboundSourceId: 2,
            certPem: '-----BEGIN CERTIFICATE-----\nMOCKCERT\n-----END CERTIFICATE-----\n',
            keyPem: '-----BEGIN PRIVATE KEY-----\nMOCKKEY\n-----END PRIVATE KEY-----\n',
          },
        ],
      },
    });
    expect(execRes.statusCode).toBe(200);
    const execBody = execRes.json<{
      ok: boolean;
      result: {
        inboundsImported: number;
        clientsImported: number;
        backupSnapshotPath: string;
        preservedSubscriptionPath: string;
      };
    }>();

    expect(execBody.ok).toBe(true);
    expect(execBody.result.inboundsImported).toBe(2);
    expect(execBody.result.clientsImported).toBe(2);
    expect(fs.existsSync(execBody.result.backupSnapshotPath)).toBe(true);
    expect(execBody.result.preservedSubscriptionPath).toBe('/legacy-sub/');

    // 3. Verify Legacy Custom Subscription Path (/legacy-sub/legacy-sub-alpha) works out-of-the-box with preserved UUIDs & byte counters!
    const legacySubRes = await app.inject({
      method: 'GET',
      url: '/legacy-sub/legacy-sub-alpha',
      headers: { 'user-agent': 'v2rayNG/1.8.20' },
    });
    expect(legacySubRes.statusCode).toBe(200);
    // Combined up = 314159265 + 111222333 = 425381598; combined down = 2718281828 + 444555666 = 3162837494
    expect(legacySubRes.headers['subscription-userinfo']).toContain(
      'upload=425381598; download=3162837494',
    );
    const uris = Buffer.from(legacySubRes.body, 'base64').toString('utf8');
    expect(uris).toContain('vless://c0ffee01-1111-2222-3333-444455556666@');
    expect(uris).toContain('pbk=REALITY_PUB_KEY_LEGACY_01');
    expect(uris).toContain('vless://c0ffee02-aaaa-bbbb-cccc-ddddeeeeffff@');
    expect(uris).toContain('path=%2Flegacy-ws-path');

    // 4. Verify Xray template was automatically rewired to exit via Firefox 127.0.0.1:10810!
    const xrayTemplate = JSON.parse(await threeXUiBridge.getXrayTemplate()) as {
      outbounds: Array<{ tag: string; settings?: { servers?: Array<{ address: string; port: number }> } }>;
    };
    expect(xrayTemplate.outbounds[0]?.tag).toBe('firefox-pool-default');
    expect(xrayTemplate.outbounds[0]?.settings?.servers?.[0]?.address).toBe('127.0.0.1');
    expect(xrayTemplate.outbounds[0]?.settings?.servers?.[0]?.port).toBe(10810);

    await app.close();
  });
});

describe('Phase 4 — TASK-4.3 & TASK-4.4: Cloudflare Tunnel (cloudflared) Cloaking, Clean IPs & Origin Firewall', () => {
  it('provisions Cloudflare Tunnel + proxied CNAMEs, locks Xray inbound to 127.0.0.1, verifies stealth DNS, and rewrites links with Clean IPs', async () => {
    const dataDir = makeTempDir();
    const { app, cfApi, threeXUiBridge, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    // Create a VLESS + gRPC inbound exposed via Cloudflare Tunnel (initially passed 0.0.0.0:24001)
    const createdInbRes = await app.inject({
      method: 'POST',
      url: '/api/inbounds',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        remark: 'Stealth-gRPC',
        listen: '0.0.0.0',
        port: 24001,
        protocol: 'vless',
        transport: 'grpc',
        security: 'none',
        serviceName: 'foxgrpc',
        cloudflareExposure: 'tunnel',
        cloudflareHostname: 'grpc.stealth-domain.com',
        clients: [
          {
            id: '77777777-aaaa-bbbb-cccc-111111111111',
            email: 'stealth-user@example.com',
            subId: 'stealthsub01',
          },
        ],
      },
    });
    expect(createdInbRes.statusCode).toBe(200);

    // Configure Cloudflare Tunnel Mode with API Token + Clean Cloudflare Anycast IPs
    const cfConfigRes = await app.inject({
      method: 'PUT',
      url: '/api/cloudflare/config',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mode: 'tunnel',
        rootDomain: 'stealth-domain.com',
        tunnelName: 'foxrouter-prod-tunnel',
        apiToken: 'cf_api_valid_token_1234567890',
        accountId: 'cf-acc-001',
        zoneId: 'cf-zone-001',
        panelHostname: 'panel.stealth-domain.com',
        subHostname: 'sub.stealth-domain.com',
        cleanIps: ['104.16.132.229', '172.67.74.226'],
      },
    });
    expect(cfConfigRes.statusCode).toBe(200);
    const cfState = cfConfigRes.json<{
      ok: boolean;
      status: {
        tunnelStatus: string;
        connectedEdgePops: string[];
        routes: Array<{ hostname: string; localTargetUrl: string; http2Origin: boolean }>;
      };
    }>().status;

    expect(cfState.tunnelStatus).toBe('healthy');
    expect(cfState.connectedEdgePops.length).toBeGreaterThan(0);
    expect(cfState.routes.length).toBe(3); // panel + subscription + grpc inbound

    // Verify gRPC inbound route automatically enabled http2Origin: true in Cloudflare Tunnel ingress!
    const grpcRoute = cfState.routes.find((r) => r.hostname === 'grpc.stealth-domain.com');
    expect(grpcRoute?.localTargetUrl).toBe('http://127.0.0.1:24001');
    expect(grpcRoute?.http2Origin).toBe(true);

    // Verify Xray inbound was automatically locked to 127.0.0.1 (zero public port exposure!)
    const inboundsAfter = await threeXUiBridge.listInbounds();
    expect(inboundsAfter[0]?.listen).toBe('127.0.0.1');

    // Verify proxied CNAME records were created in Cloudflare DNS
    const dnsRecords = cfApi.getSimulatedDnsRecords();
    expect(dnsRecords.some((r) => r.name === 'panel.stealth-domain.com' && r.proxied)).toBe(true);
    expect(dnsRecords.some((r) => r.name === 'grpc.stealth-domain.com' && r.proxied)).toBe(true);

    // Run VPS IP Stealth Self-Test
    const stealthCheckRes = await app.inject({
      method: 'POST',
      url: '/api/cloudflare/stealth-check',
      headers: { authorization: `Bearer ${token}` },
      payload: { vpsPublicIp: '198.51.100.42' },
    });
    expect(stealthCheckRes.statusCode).toBe(200);
    const stealthBody = stealthCheckRes.json<{
      verified: boolean;
      cloudflareAnycastDetected: boolean;
      vpsPublicIpExposed: boolean;
    }>();
    expect(stealthBody.verified).toBe(true);
    expect(stealthBody.cloudflareAnycastDetected).toBe(true);
    expect(stealthBody.vpsPublicIpExposed).toBe(false);

    // Verify Subscription feed emits primary hostname + 2 Clean-IP TLS :443 endpoints (3 links total) and NEVER leaks 198.51.100.42 or 24001!
    const subJsonRes = await app.inject({
      method: 'GET',
      url: '/sub/stealthsub01?format=json',
    });
    expect(subJsonRes.statusCode).toBe(200);
    const subJson = subJsonRes.json<{ links: Array<{ uri: string }> }>();
    expect(subJson.links.length).toBe(3);
    expect(subJson.links[0]?.uri).toContain('@grpc.stealth-domain.com:443?');
    expect(subJson.links[0]?.uri).toContain('security=tls');
    expect(subJson.links[1]?.uri).toContain('@104.16.132.229:443?');
    expect(subJson.links[1]?.uri).toContain('sni=grpc.stealth-domain.com');
    expect(subJson.links[2]?.uri).toContain('@172.67.74.226:443?');
    expect(JSON.stringify(subJson)).not.toContain('24001');

    // Verify VLESS + XHTTP ALPN includes h3,h2,http/1.1 when wrapped in Cloudflare Tunnel
    const xhttpLinks = generateClientShareLinks(
      {
        ...inboundsAfter[0]!,
        transport: 'xhttp',
        path: '/split',
      },
      inboundsAfter[0]!.clients[0]!,
      { publicHost: '198.51.100.42', cleanCloudflareIps: ['104.16.132.229'] },
    );
    expect(xhttpLinks[0]?.uri).toContain('alpn=h3%2Ch2%2Chttp%2F1.1');

    // Verify UFW Origin Firewall script generation
    const fwRes = await app.inject({
      method: 'GET',
      url: '/api/cloudflare/firewall-script?sshPort=2222',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fwRes.statusCode).toBe(200);
    expect(fwRes.body).toContain('ufw allow 2222/tcp');
    expect(fwRes.body).toContain('ZERO open public proxy or panel ports');
    // Tunnel mode must be non-destructive and must state that UFW cannot cause 1033/502
    expect(fwRes.body).not.toContain('ufw --force reset');
    expect(fwRes.body).toContain('EGRESS-ONLY');
    expect(fwRes.body).toContain('1033');
    // ...but an explicit reset=1 still yields the destructive variant
    const resetFw = await app.inject({
      method: 'GET',
      url: '/api/cloudflare/firewall-script?sshPort=2222&reset=1',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resetFw.body).toContain('ufw --force reset');

    await app.close();
  });

  it('auto-discovers Cloudflare Zone ID & Account ID from domain alone and returns tunnelToken for CLI', async () => {
    const dataDir = makeTempDir();
    const { app, cfApi, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    // Omit accountId and zoneId — only pass apiToken + rootDomain + panelHostname
    const cfAutoRes = await app.inject({
      method: 'PUT',
      url: '/api/cloudflare/config',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mode: 'tunnel',
        rootDomain: 'auto-domain.com',
        panelHostname: 'panel.auto-domain.com',
        subHostname: 'sub.auto-domain.com',
        apiToken: 'cf_api_auto_token_1234567890',
      },
    });
    expect(cfAutoRes.statusCode).toBe(200);
    const body = cfAutoRes.json<{
      ok: boolean;
      tunnelToken: string | null;
      status: { accountId: string; zoneId: string; panelHostname: string };
    }>();

    expect(body.ok).toBe(true);
    expect(body.tunnelToken).toBeTruthy();
    expect(body.status.accountId).toBe('sim-account-auto-001');
    expect(body.status.zoneId).toBe('sim-zone-auto-001');
    expect(body.status.panelHostname).toBe('panel.auto-domain.com');

    const dnsRecords = cfApi.getSimulatedDnsRecords();
    expect(dnsRecords.some((r) => r.name === 'panel.auto-domain.com' && r.proxied)).toBe(true);

    await app.close();
  });

  it('creates proxied A records (orange cloud) for Orange-Cloud CDN mode so the domain never hits Error 1003', async () => {
    const dataDir = makeTempDir();
    const { app, cfApi, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    const panelOnly = await app.inject({
      method: 'PUT',
      url: '/api/cloudflare/config',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mode: 'cdn_origin_lock',
        rootDomain: 'cdn-domain.com',
        apiToken: 'cf_api_valid_token_1234567890',
        zoneId: 'cf-zone-001',
        panelHostname: 'panel.cdn-domain.com',
        subHostname: 'sub.cdn-domain.com',
      },
    });
    expect(panelOnly.statusCode).toBe(200);

    // configureAndSync must have already created orange-cloud A records for BOTH hostnames
    // (public IP detection falls back gracefully when the sandbox has no internet egress).
    const autoRecords = cfApi.getSimulatedDnsRecords().filter((r) => r.proxied);
    for (const host of ['panel.cdn-domain.com', 'sub.cdn-domain.com']) {
      expect(autoRecords.some((r) => r.name === host)).toBe(true);
    }
    expect(autoRecords.find((r) => r.name === 'panel.cdn-domain.com')?.content).toMatch(
      /^[0-9a-fA-F:.]+$/,
    );

    // Direct API contract: proxied A record replaces any stale CNAME on the same hostname.
    const created = await cfApi.ensureProxiedARecord({
      apiToken: 'cf_api_valid_token_1234567890',
      zoneId: 'cf-zone-001',
      hostname: 'panel.cdn-domain.com',
      publicIp: '198.51.100.42',
    });
    expect(created).toEqual({
      hostname: 'panel.cdn-domain.com',
      target: '198.51.100.42',
      proxied: true,
    });

    const records = cfApi.getSimulatedDnsRecords();
    expect(
      records.some(
        (r) => r.name === 'panel.cdn-domain.com' && r.content === '198.51.100.42' && r.proxied,
      ),
    ).toBe(true);

    // A non-IP "public host" (e.g. an unresolved domain) must never create a bogus A record.
    const skipped = await cfApi.ensureProxiedARecord({
      apiToken: 'cf_api_valid_token_1234567890',
      zoneId: 'cf-zone-001',
      hostname: 'bad.cdn-domain.com',
      publicIp: 'panel.cdn-domain.com',
    });
    expect(skipped).toBeNull();

    // CDN mode exposes routes but never spins a cloudflared tunnel CNAME.
    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/cloudflare/status',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json<{ mode: string; routes: Array<{ hostname: string }> }>();
    expect(status.mode).toBe('cdn_origin_lock');
    expect(status.routes.some((r) => r.hostname === 'panel.cdn-domain.com')).toBe(true);

    // Domain diagnostics must warn about the non-proxied :3000 origin port (Error 1003 cause)
    const diagRes = await app.inject({
      method: 'GET',
      url: '/api/cloudflare/domain-diagnostics',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(diagRes.statusCode).toBe(200);
    const diag = diagRes.json<{
      mode: string;
      cloudflareProxyPorts: number[];
      findings: Array<{ code: string; severity: string }>;
    }>();
    expect(diag.mode).toBe('cdn_origin_lock');
    expect(diag.cloudflareProxyPorts).toContain(8080);
    expect(diag.cloudflareProxyPorts).not.toContain(3000);
    expect(diag.findings.some((f) => f.code === '1003')).toBe(true);

    await app.close();
  });


  it('restarts the tunnel connector and reports /ready readiness (Error 1033 recovery)', async () => {
    const dataDir = makeTempDir();
    const { app, bootInfo } = await createServer({ dataDir });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: bootInfo.generatedInitialPassword },
    });
    const { token } = loginRes.json<{ token: string }>();

    // Configure Tunnel mode (simulation => connector reports healthy with edge PoPs)
    const cfg = await app.inject({
      method: 'PUT',
      url: '/api/cloudflare/config',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mode: 'tunnel',
        rootDomain: 'tunnel-domain.com',
        apiToken: 'cf_api_valid_token_1234567890',
        accountId: 'cf-acc-001',
        zoneId: 'cf-zone-001',
        panelHostname: 'panel.tunnel-domain.com',
        subHostname: 'sub.tunnel-domain.com',
      },
    });
    expect(cfg.statusCode).toBe(200);

    const restart = await app.inject({
      method: 'POST',
      url: '/api/cloudflare/tunnel/restart',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(restart.statusCode).toBe(200);
    const body = restart.json<{
      ok: boolean;
      status: { tunnelStatus: string; routes: Array<{ hostname: string; localTargetUrl: string }> };
      readiness: { readyConnections: number; originPort: number };
    }>();
    expect(body.ok).toBe(true);
    expect(body.status.tunnelStatus).toBe('healthy');
    // Ingress must point at the in-container origin port (3000), never the published host port.
    expect(body.status.routes.find((r) => r.hostname === 'panel.tunnel-domain.com')?.localTargetUrl).toBe(
      'http://127.0.0.1:3000',
    );
    expect(body.readiness.originPort).toBe(3000);

    // Diagnostics expose readiness so the UI can show "Tunnel ready · N conns"
    const diag = await app.inject({
      method: 'GET',
      url: '/api/cloudflare/domain-diagnostics',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(diag.statusCode).toBe(200);
    const diagBody = diag.json<{ readiness: { readyConnections: number; originPort: number }; findings: Array<{ code: string }> }>();
    expect(diagBody.readiness.originPort).toBe(3000);
    expect(diagBody.findings.some((f) => f.code === '502-origin')).toBe(true);

    await app.close();
  });

});
