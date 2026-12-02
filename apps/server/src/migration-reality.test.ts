import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, generateClientShareLinks } from './index.js';
import { compileXrayInbounds } from './engine/xray-config-compiler.js';

const GIB = 1024 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-migration-port-'));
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

/** 3x-ui v2.x x-ui.db carrying one VLESS+REALITY inbound with a vision client. */
function buildRealityXuiDbBuffer(): Buffer {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'x-ui.db');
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

  db.prepare(
    `INSERT INTO inbounds (id, user_id, up, down, total, remark, enable, expiry_time, listen, port, protocol, settings, stream_settings, tag, sniffing)
     VALUES (1, 1, 1000, 2000, 0, 'Migrated-VLESS-REALITY', 1, 0, '0.0.0.0', 24300, 'vless', ?, ?, 'in-24300-tcp', '{"enabled":true,"destOverride":["http","tls","quic"]}')`,
  ).run(
    JSON.stringify({
      clients: [
        {
          id: 'c0ffee01-1111-2222-3333-444455556666',
          email: 'migrated@example.test',
          flow: 'xtls-rprx-vision',
          subId: 'migratedsub1',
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
        privateKey: 'REALITY_PRIVATE_KEY_SERVER',
        shortIds: ['deadbeef'],
        settings: {
          publicKey: 'REALITY_PUB_KEY_MIGRATION_01',
          fingerprint: 'chrome',
          spiderX: '/',
        },
      },
    }),
  );

  db.prepare(`INSERT INTO settings (key, value) VALUES ('subPath', '/legacy-sub/')`).run();

  db.close();
  return fs.readFileSync(dbPath);
}

describe('x-ui.db migration through the 3x-ui creation port', () => {
  it('imports a REALITY inbound, preserves client identity, compiles, and links like 3x-ui clients', async () => {
    const dataDir = makeTempDir();
    const buffer = buildRealityXuiDbBuffer();
    const { app, threeXUiBridge, migrationExecutor } = await createServer({ dataDir });

    const preview = await migrationExecutor.previewUpload(buffer, 'x-ui.db');
    expect(preview.totalInbounds).toBe(1);
    expect(preview.totalClients).toBe(1);

    const result = await migrationExecutor.executeMigration({
      previewId: preview.previewId,
      mode: 'mirror',
      selectedInboundSourceIds: [1],
      targetPoolId: 'pool-default',
      preserveSubscriptionPath: true,
      portOverrides: {},
    });
    expect(result.inboundsImported).toBe(1);
    expect(result.clientsImported).toBe(1);

    const [inbound] = await threeXUiBridge.listInbounds();
    expect(inbound).toBeDefined();
    // 3x-ui tag semantics: in-<port>-<bits>.
    expect(inbound!.tag).toBe('in-24300-tcp');
    expect(inbound!.security).toBe('reality');
    expect(inbound!.realityPublicKey).toBe('REALITY_PUB_KEY_MIGRATION_01');
    expect(inbound!.realityShortId).toBe('deadbeef');
    expect(inbound!.realityDest).toBe('www.apple.com:443');
    expect(inbound!.sni).toBe('www.apple.com');
    expect(inbound!.clients[0]).toMatchObject({
      email: 'migrated@example.test',
      flow: 'xtls-rprx-vision',
      subId: 'migratedsub1',
    });

    // The imported inbound compiles into a working Xray config; the REALITY
    // private key stays server-side.
    const compiled = compileXrayInbounds(await threeXUiBridge.listInbounds());
    const stream = compiled[0]!.streamSettings as {
      realitySettings: Record<string, unknown> & { privateKey: string };
    };
    expect(stream.realitySettings.privateKey).toBe('REALITY_PRIVATE_KEY_SERVER');
    expect(stream.realitySettings.dest).toBe('www.apple.com:443');

    // Share links expose the public key only, plus the configured fingerprint.
    const [link] = generateClientShareLinks(inbound!, inbound!.clients[0]!, {
      publicHost: '203.0.113.10',
    });
    expect(link!.uri).toContain('security=reality');
    expect(link!.uri).toContain('pbk=REALITY_PUB_KEY_MIGRATION_01');
    expect(link!.uri).toContain('sni=www.apple.com');
    expect(link!.uri).toContain('fp=chrome');
    expect(link!.uri).toContain('sid=deadbeef');
    expect(link!.uri).toContain('flow=xtls-rprx-vision');
    expect(link!.uri).not.toContain('REALITY_PRIVATE_KEY_SERVER');

    // Clients created after the migration get 3x-ui creation semantics too.
    const added = await threeXUiBridge.addClient(inbound!.id, { email: 'second@example.test' });
    expect(added.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(added.subId).toMatch(/^[a-z0-9]{16}$/);
    await expect(
      threeXUiBridge.addClient(inbound!.id, { email: 'migrated@example.test' }),
    ).rejects.toThrow(/Duplicate email/);

    await app.close();
  });
});
