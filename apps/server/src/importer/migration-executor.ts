import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ExecuteMigrationInput,
  ProxyPoolSchema,
  V2RayInbound,
  XuiMigrationPreview,
} from '@foxrouter/shared';
import type { InboundEngineBridge } from '../bridges/threexui.bridge.js';
import type { DatabaseContext, SettingsRepository } from '../db/index.js';
import { migrationRuns, proxyPools, systemSettings } from '../db/schema.js';
import { compileXrayRoutingTemplate } from '../engine/xray-routing-compiler.js';
import {
  fillStreamDefaults,
  generateUniqueInboundTag,
  inboundTransportBits,
  normalizeStreamNetworkKey,
} from '../engine/xui-create.js';
import { decryptSecret } from '../security/vault.js';
import { buildMigrationReadinessPreview } from './readiness-analyzer.js';
import { ParsedXuiDatabase, parseXuiSqliteBuffer } from './xui-sqlite-parser.js';

interface CachedMigrationPreview {
  preview: XuiMigrationPreview;
  parsed: ParsedXuiDatabase;
  createdAtMs: number;
}

export interface UploadedTlsCertificatePair {
  inboundSourceId: number;
  certPem: string;
  keyPem: string;
}

export interface MigrationExecutionResult {
  migrationRunId: string;
  mode: 'mirror' | 'merge';
  inboundsImported: number;
  clientsImported: number;
  preservedTrafficBytes: number;
  preservedSubscriptionPath: string;
  backupSnapshotPath: string;
  importedInbounds: V2RayInbound[];
}

/**
 * Coordinates two-step Zero-Reconfig `x-ui.db` SQLite migrations:
 * 1. `previewUpload`: parses SQLite buffer in sandboxed read-only mode & caches preview.
 * 2. `executeMigration`: writes timestamped rollback snapshot, applies TLS cert remappings,
 *    provisions supported inbounds + exact client UUIDs/keys/traffic/expiry into native engines, preserves
 *    custom `subPath`, and rewires all Xray egress to the Firefox Account Chain.
 */
export class XuiMigrationExecutor {
  private readonly previewCache = new Map<string, CachedMigrationPreview>();

  constructor(
    private readonly dbContext: DatabaseContext,
    private readonly settingsRepo: SettingsRepository,
    private readonly threeXUiBridge: InboundEngineBridge,
  ) {}

  async previewUpload(
    sqliteBuffer: Buffer,
    sourceFilename: string,
  ): Promise<XuiMigrationPreview> {
    this.pruneExpiredPreviews();
    const parsed = parseXuiSqliteBuffer(sqliteBuffer, sourceFilename);
    const existingInbounds = await this.threeXUiBridge.listInbounds();

    const preview = buildMigrationReadinessPreview({
      parsed,
      sourceFilename,
      existingInbounds,
    });

    this.previewCache.set(preview.previewId, {
      preview,
      parsed,
      createdAtMs: Date.now(),
    });

    return preview;
  }

  getCachedPreview(previewId: string): XuiMigrationPreview | null {
    const cached = this.previewCache.get(previewId);
    return cached ? cached.preview : null;
  }

  async executeMigration(
    input: ExecuteMigrationInput,
    uploadedCerts: UploadedTlsCertificatePair[] = [],
  ): Promise<MigrationExecutionResult> {
    const cached = this.previewCache.get(input.previewId);
    if (!cached) {
      throw new Error(
        `Migration preview "${input.previewId}" expired or not found; please re-upload x-ui.db`,
      );
    }

    const { preview, parsed } = cached;
    const selectedSet = new Set(input.selectedInboundSourceIds);
    const toImport = parsed.inbounds.filter((i) => selectedSet.has(i.id));
    if (toImport.length === 0) {
      throw new Error('No matching inbounds selected for migration');
    }
    // Fail before snapshot or mutation if the selected source protocol has no
    // native runtime in this build. This keeps migrations all-or-nothing.
    for (const inbound of toImport) {
      this.threeXUiBridge.validateInbound?.(inbound);
      this.threeXUiBridge.validateInboundProtocol?.(inbound.protocol);
    }

    // 1. Save automatic rollback snapshot of existing 3x-ui state before any mutation!
    const existingInbounds = await this.threeXUiBridge.listInbounds();
    const existingTemplate = await this.threeXUiBridge.getXrayTemplate();
    const snapshotsDir = path.join(this.dbContext.dataDir, 'migration-snapshots');
    fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });

    const runId = `mig-${randomUUID().slice(0, 12)}`;
    const snapshotPath = path.join(
      snapshotsDir,
      `pre-${runId}-${Date.now()}.json`,
    );
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify(
        {
          savedAt: new Date().toISOString(),
          previousInbounds: existingInbounds,
          previousXrayTemplate: existingTemplate,
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );

    // 2. Write any uploaded TLS certificate/key PEM pairs to managed certs directory
    const certMap = new Map<number, { certFile: string; keyFile: string }>();
    if (uploadedCerts.length > 0) {
      const certsDir = path.join(this.dbContext.dataDir, 'certs');
      fs.mkdirSync(certsDir, { recursive: true, mode: 0o700 });
      for (const pair of uploadedCerts) {
        const certFile = path.join(certsDir, `inbound-${pair.inboundSourceId}.crt`);
        const keyFile = path.join(certsDir, `inbound-${pair.inboundSourceId}.key`);
        fs.writeFileSync(certFile, pair.certPem, { mode: 0o600 });
        fs.writeFileSync(keyFile, pair.keyPem, { mode: 0o600 });
        certMap.set(pair.inboundSourceId, { certFile, keyFile });
      }
    }

    // 3. If Clean Mirror mode, clear existing 3x-ui inbounds first
    if (input.mode === 'mirror') {
      for (const oldInb of existingInbounds) {
        await this.threeXUiBridge.deleteInbound(oldInb.id);
      }
    }

    let nextMergeId =
      input.mode === 'merge' && existingInbounds.length > 0
        ? Math.max(...existingInbounds.map((i) => i.id)) + 1
        : 1;
    // 3x-ui resolveInboundTag semantics: `in-<port>-<bits>`, deduped with -2…-99.
    const takenTags = new Set(existingInbounds.map((inbound) => inbound.tag));

    const importedInbounds: V2RayInbound[] = [];
    let clientsImported = 0;
    let preservedTrafficBytes = 0;

    for (const srcInbound of toImport) {
      const targetId =
        input.mode === 'mirror' ? srcInbound.id : nextMergeId++;

      const overridePort = input.portOverrides[String(srcInbound.id)];
      const finalPort = overridePort ?? srcInbound.port;
      const bits = inboundTransportBits(
        srcInbound.protocol,
        srcInbound.rawStreamSettingsJson,
        srcInbound.rawSettingsJson,
      );
      const finalTag = generateUniqueInboundTag(
        finalPort,
        bits,
        (candidate) => takenTags.has(candidate),
      );
      takenTags.add(finalTag);

      let rawStreamSettingsJson = normalizeStreamNetworkKey(srcInbound.rawStreamSettingsJson);
      try {
        // 3x-ui normalizeStreamSettings: keep the imported payload, add any
        // missing sub-settings shells so the compiled config matches a
        // natively created inbound.
        const parsed: unknown = JSON.parse(rawStreamSettingsJson);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rawStreamSettingsJson = JSON.stringify(
            fillStreamDefaults(parsed as Record<string, unknown>),
          );
        }
      } catch {
        // Keep original rawStreamSettingsJson if malformed
      }
      const mappedCert = certMap.get(srcInbound.id);
      if (mappedCert) {
        try {
          const streamObj = JSON.parse(rawStreamSettingsJson) as Record<string, unknown>;
          const tlsSettings = (streamObj.tlsSettings as Record<string, unknown>) ?? {};
          tlsSettings.certificates = [
            {
              certificateFile: mappedCert.certFile,
              keyFile: mappedCert.keyFile,
            },
          ];
          streamObj.tlsSettings = tlsSettings;
          rawStreamSettingsJson = JSON.stringify(streamObj);
        } catch {
          // Keep original rawStreamSettingsJson if malformed
        }
      }

      const remappedClients = srcInbound.clients.map((c) => ({
        ...c,
        inboundId: targetId,
      }));

      clientsImported += remappedClients.length;
      preservedTrafficBytes += srcInbound.upBytes + srcInbound.downBytes;
      for (const c of remappedClients) {
        preservedTrafficBytes += c.upBytes + c.downBytes;
      }

      const hydratedInbound: V2RayInbound = {
        ...srcInbound,
        id: targetId,
        port: finalPort,
        tag: finalTag,
        listen: srcInbound.listen === '127.0.0.1' ? '0.0.0.0' : srcInbound.listen,
        targetPoolId: input.targetPoolId || 'pool-default',
        clients: remappedClients,
        rawStreamSettingsJson,
      };

      const saved = this.threeXUiBridge.simulationMode
        ? this.threeXUiBridge.seedOrReplaceInbound(hydratedInbound)
        : await this.threeXUiBridge.addInbound({
            remark: hydratedInbound.remark,
            listen: hydratedInbound.listen,
            port: hydratedInbound.port,
            protocol: hydratedInbound.protocol,
            transport: hydratedInbound.transport,
            security: hydratedInbound.security,
            path: hydratedInbound.path,
            serviceName: hydratedInbound.serviceName,
            sni: hydratedInbound.sni,
            realityPublicKey: hydratedInbound.realityPublicKey,
            realityShortId: hydratedInbound.realityShortId,
            realityDest: hydratedInbound.realityDest,
            targetPoolId: hydratedInbound.targetPoolId,
            totalBytes: hydratedInbound.totalBytes,
            expiryTime: hydratedInbound.expiryTime,
            enable: hydratedInbound.enable,
            rawSettingsJson: hydratedInbound.rawSettingsJson,
            rawStreamSettingsJson: hydratedInbound.rawStreamSettingsJson,
            rawSniffingJson: hydratedInbound.rawSniffingJson,
            clients: remappedClients,
          });

      importedInbounds.push(saved);
    }

    // 4. Preserve legacy subscription URL path in system_settings so existing client sub URLs keep working!
    let preservedSubPath = '/sub/';
    if (input.preserveSubscriptionPath && parsed.subscriptionConfig.subPath) {
      preservedSubPath = parsed.subscriptionConfig.subPath;
      const nowIso = new Date().toISOString();
      this.dbContext.db
        .insert(systemSettings)
        .values({
          key: 'legacy_subscription_config',
          valueJson: JSON.stringify(parsed.subscriptionConfig),
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: {
            valueJson: JSON.stringify(parsed.subscriptionConfig),
            updatedAt: nowIso,
          },
        })
        .run();
    }

    // 5. Recompile Xray routing so ALL migrated inbounds exit via our Firefox Account Chain!
    await this.recompileXrayForCurrentPools();

    // 6. Record audit entry in `migration_runs`
    const nowIso = new Date().toISOString();
    this.dbContext.db
      .insert(migrationRuns)
      .values({
        id: runId,
        importedAt: nowIso,
        sourceFilename: preview.sourceFilename,
        detectedSchemaVersion: preview.detectedSchemaVersion,
        mode: input.mode,
        inboundsImported: importedInbounds.length,
        clientsImported,
        backupSnapshotPath: snapshotPath,
      })
      .run();

    this.previewCache.delete(input.previewId);

    return {
      migrationRunId: runId,
      mode: input.mode,
      inboundsImported: importedInbounds.length,
      clientsImported,
      preservedTrafficBytes,
      preservedSubscriptionPath: preservedSubPath,
      backupSnapshotPath: snapshotPath,
      importedInbounds,
    };
  }

  listMigrationHistory() {
    return this.dbContext.db.select().from(migrationRuns).all();
  }

  private async recompileXrayForCurrentPools(): Promise<void> {
    const poolRows = this.dbContext.db.select().from(proxyPools).all();
    const poolsWithCreds = poolRows.map((row) => ({
      pool: ProxyPoolSchema.parse({
        id: row.id,
        name: row.name,
        listenHost: '127.0.0.1',
        listenPort: row.listenPort,
        socksUsername: row.socksUsername,
        countryPin: row.countryPin,
        serverPin: row.serverPin,
        transport: row.transport,
        ipVersion: row.ipVersion,
        activeAccountId: row.activeAccountId,
        status: 'running',
        isDefault: row.isDefault,
      }),
      socksPassword: decryptSecret(
        row.encryptedSocksPassword,
        this.dbContext.masterKey,
      ),
    }));

    const allInbounds = await this.threeXUiBridge.listInbounds();
    const nonWebPolicy = this.settingsRepo.getNonWebPortPolicy();
    const template = compileXrayRoutingTemplate({
      pools: poolsWithCreds,
      nonWebPolicy,
      inbounds: allInbounds,
    });
    await this.threeXUiBridge.updateXrayTemplate(JSON.stringify(template, null, 2), true);
  }

  private pruneExpiredPreviews(): void {
    const now = Date.now();
    for (const [key, entry] of this.previewCache.entries()) {
      if (now - entry.createdAtMs > 30 * 60 * 1000) {
        this.previewCache.delete(key);
      }
    }
  }
}
