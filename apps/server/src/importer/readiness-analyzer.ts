import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  MigratedInboundPreview,
  MissingTlsCertItem,
  V2RayInbound,
  XuiMigrationPreview,
} from '@foxrouter/shared';
import type { ParsedXuiDatabase } from './xui-sqlite-parser.js';

const RESERVED_SYSTEM_PORTS = new Set([22, 2053, 3000, 10085, 10810, 10820]);

function summarizePreservedKeys(inbound: V2RayInbound): string {
  const parts: string[] = [`${inbound.clients.length} client UUID/secret(s)`];
  if (inbound.security === 'reality') {
    parts.push('REALITY private/public keypair & shortIds');
  } else if (inbound.security === 'tls') {
    parts.push(`TLS SNI (${inbound.sni || 'cert'})`);
  }
  if (inbound.protocol === 'wireguard' || inbound.protocol === 'amneziawg') {
    parts.push('WireGuard peer curve25519 keys');
  }
  if (inbound.protocol === 'shadowsocks') {
    parts.push('Shadowsocks cipher & master key');
  }
  return parts.join(' + ');
}

/**
 * Produces a Pre-Flight Readiness Report comparing a parsed `x-ui.db` against
 * active host/panel ports and TLS certificate file availability.
 */
export function buildMigrationReadinessPreview(params: {
  parsed: ParsedXuiDatabase;
  sourceFilename: string;
  existingInbounds: V2RayInbound[];
  additionalReservedPorts?: number[];
  previewId?: string;
}): XuiMigrationPreview {
  const {
    parsed,
    sourceFilename,
    existingInbounds,
    additionalReservedPorts = [],
    previewId = `mig-prev-${randomUUID().slice(0, 12)}`,
  } = params;

  const occupiedPorts = new Set<number>([
    ...RESERVED_SYSTEM_PORTS,
    ...additionalReservedPorts,
    ...existingInbounds.map((i) => i.port),
  ]);

  let totalClients = 0;
  let totalPreservedTrafficBytes = 0;
  const warnings: string[] = [];

  const previewInbounds: MigratedInboundPreview[] = parsed.inbounds.map((inb) => {
    totalClients += inb.clients.length;
    totalPreservedTrafficBytes += inb.upBytes + inb.downBytes;
    for (const c of inb.clients) {
      totalPreservedTrafficBytes += c.upBytes + c.downBytes;
    }

    if (inb.protocol === 'wireguard' || inb.protocol === 'amneziawg') {
      warnings.push(
        `Inbound "${inb.remark}" uses ${inb.protocol.toUpperCase()}, which is not imported because this installation remains TUN-free.`,
      );
    }
    if (inb.protocol === 'mtproto') {
      warnings.push(
        `Inbound "${inb.remark}" uses MTProto, which cannot be imported until a native MTProxy runtime is installed.`,
      );
    }
    if (
      ['hysteria', 'tuic', 'mixed'].includes(inb.protocol) &&
      inb.clients.some((client) => client.totalBytes > 0)
    ) {
      warnings.push(
        `Inbound "${inb.remark}" has sing-box clients with byte quotas; this build lacks sing-box per-user traffic stats, so the inbound cannot be imported with quotas enabled.`,
      );
    }

    const hasPortConflict = occupiedPorts.has(inb.port);
    if (hasPortConflict) {
      warnings.push(
        `Inbound "${inb.remark}" (port ${inb.port}) conflicts with an active port; use Clean Mirror mode or assign a port override if merging.`,
      );
    }

    return {
      sourceId: inb.id,
      remark: inb.remark,
      tag: inb.tag,
      port: inb.port,
      listen: inb.listen,
      protocol: inb.protocol,
      transport: inb.transport,
      security: inb.security,
      enable: inb.enable,
      clientCount: inb.clients.length,
      upBytes: inb.upBytes,
      downBytes: inb.downBytes,
      hasPortConflict,
      preserveKeysSummary: summarizePreservedKeys(inb),
    };
  });

  const tlsCertRequirements: MissingTlsCertItem[] = parsed.tlsCertRefs.map((ref) => {
    const existsOnHost =
      Boolean(ref.certificateFilePath && fs.existsSync(ref.certificateFilePath)) &&
      Boolean(ref.keyFilePath && fs.existsSync(ref.keyFilePath));

    if (!existsOnHost) {
      warnings.push(
        `Inbound "${ref.inboundRemark}" references TLS cert "${ref.certificateFilePath}" which is not yet on this VPS; upload the matching .crt/.key before enabling it.`,
      );
    }

    return {
      inboundId: ref.inboundId,
      inboundRemark: ref.inboundRemark,
      sni: ref.sni,
      certificateFilePath: ref.certificateFilePath,
      keyFilePath: ref.keyFilePath,
      existsOnHost,
    };
  });


  return {
    previewId,
    sourceFilename,
    fileSizeBytes: parsed.fileSizeBytes,
    detectedSchemaVersion: parsed.schemaVersion,
    totalInbounds: parsed.inbounds.length,
    totalClients,
    totalPreservedTrafficBytes,
    inbounds: previewInbounds,
    tlsCertRequirements,
    subscriptionConfig: parsed.subscriptionConfig,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}
