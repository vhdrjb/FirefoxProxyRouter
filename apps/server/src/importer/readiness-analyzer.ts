import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  CLOUDFLARE_TUNNEL_TRANSPORTS,
  MigratedInboundPreview,
  MissingTlsCertItem,
  TunnelCompatibilityBadge,
  V2RayInbound,
  XuiMigrationPreview,
} from '@foxrouter/shared';
import type { ParsedXuiDatabase } from './xui-sqlite-parser.js';

const RESERVED_SYSTEM_PORTS = new Set([22, 2053, 3000, 10810, 10820]);

const TUNNEL_CAPABLE_PROTOCOLS = new Set(['vless', 'vmess', 'trojan']);

export function classifyInboundCloudflareCompatibility(inbound: V2RayInbound): {
  badge: TunnelCompatibilityBadge;
  reason: string;
} {
  if (!TUNNEL_CAPABLE_PROTOCOLS.has(inbound.protocol)) {
    return {
      badge: 'direct_or_dns_only',
      reason: `${inbound.protocol.toUpperCase()} uses raw UDP/TCP framing that Cloudflare's HTTP reverse proxy cannot carry; requires Direct VPS port or DNS-Only record.`,
    };
  }

  if (inbound.security === 'reality') {
    return {
      badge: 'direct_or_dns_only',
      reason:
        'XTLS-REALITY requires raw TLS ClientHello passthrough to your server; Cloudflare terminates outer TLS at its edge.',
    };
  }

  if (!CLOUDFLARE_TUNNEL_TRANSPORTS.includes(inbound.transport)) {
    return {
      badge: 'direct_or_dns_only',
      reason: `Transport "${inbound.transport}" is not HTTP-multiplexed; switch transport to WS, XHTTP, HTTPUpgrade, or gRPC for Cloudflare Tunnel stealth.`,
    };
  }

  if (inbound.transport === 'grpc') {
    return {
      badge: 'tunnel_compatible',
      reason:
        '100% compatible with Cloudflare Tunnel (`http2Origin: true`) & Orange-Cloud gRPC proxy — hides VPS IP completely.',
    };
  }

  return {
    badge: 'tunnel_compatible',
    reason: `100% compatible with Cloudflare Tunnel (cloudflared) over ${inbound.transport.toUpperCase()} — zero open VPS ports required.`,
  };
}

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
 * active host/panel ports, TLS certificate file availability, and Cloudflare Tunnel compatibility.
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
  let tunnelCompatibleCount = 0;
  let directRequiredCount = 0;
  const warnings: string[] = [];

  const previewInbounds: MigratedInboundPreview[] = parsed.inbounds.map((inb) => {
    totalClients += inb.clients.length;
    totalPreservedTrafficBytes += inb.upBytes + inb.downBytes;
    for (const c of inb.clients) {
      totalPreservedTrafficBytes += c.upBytes + c.downBytes;
    }

    const compat = classifyInboundCloudflareCompatibility(inb);
    if (compat.badge === 'tunnel_compatible') {
      tunnelCompatibleCount++;
    } else {
      directRequiredCount++;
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
      tunnelCompatibility: compat.badge,
      tunnelCompatibilityReason: compat.reason,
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
        `Inbound "${ref.inboundRemark}" references TLS cert "${ref.certificateFilePath}" which is not yet on this VPS; upload your .crt/.key or wrap via Cloudflare Tunnel.`,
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

  if (directRequiredCount > 0) {
    warnings.push(
      `${directRequiredCount} inbound(s) use REALITY or raw TCP/UDP and require direct DNS/IP connectivity rather than Cloudflare HTTP Tunnel.`,
    );
  }

  return {
    previewId,
    sourceFilename,
    fileSizeBytes: parsed.fileSizeBytes,
    detectedSchemaVersion: parsed.schemaVersion,
    totalInbounds: parsed.inbounds.length,
    totalClients,
    totalPreservedTrafficBytes,
    tunnelCompatibleCount,
    directRequiredCount,
    inbounds: previewInbounds,
    tlsCertRequirements,
    subscriptionConfig: parsed.subscriptionConfig,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}
