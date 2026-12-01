import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

describe('Direct-DNS deployment and installer', () => {
  it('publishes the panel on the VPS and contains no Tunnel service', () => {
    const compose = fs.readFileSync(path.join(repoRoot, 'deploy/docker-compose.yml'), 'utf8');
    const panelDocker = fs.readFileSync(path.join(repoRoot, 'deploy/Dockerfile.panel'), 'utf8');
    expect(compose).toContain('network_mode: host');
    expect(compose).toContain('PORT: ${FOXROUTER_PANEL_PORT:-3000}');
    expect(compose).not.toMatch(/^\s+ports:/m);
    expect(compose).not.toContain('cloudflared:');
    expect(compose).not.toContain('profiles:\n      - tunnel');
    expect(panelDocker).not.toContain('cloudflared');
  });

  it('generates a direct-public-IP installer plan and always keeps SSH allowed', () => {
    const output = fs.mkdtempSync(path.join('/tmp', 'foxrouter-direct-dns-'));
    try {
      const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
      execFileSync('bash', [
        path.join(repoRoot, 'deploy/install.sh'), '--dry-run',
        '--firewall-profile', 'standard', '--ssh-port', '2222',
        '--output-dir', output,
      ]);
      const env = fs.readFileSync(path.join(output, '.env'), 'utf8');
      const firewall = fs.readFileSync(path.join(output, 'ufw-apply.sh'), 'utf8');
      expect(env).toContain('FOXROUTER_BIND_HOST=0.0.0.0');
      expect(env).toContain('FOXROUTER_SSH_PORT=2222');
      expect(env).not.toContain('TUNNEL');
      expect(firewall).toContain('ufw allow 2222/tcp');
      expect(firewall).toContain('ufw allow 3000/tcp');
      expect(firewall).not.toContain('cloudflare');
      expect(firewall).not.toContain('ufw --force reset');
      expect(() => execFileSync('bash', [
        path.join(repoRoot, 'deploy/install.sh'), '--dry-run',
        '--firewall-profile', 'tunnel', '--output-dir', output,
      ])).toThrow();
    } finally {
      fs.rmSync(output, { recursive: true, force: true });
    }
  });

  it('documents direct DNS management without Tunnel CLI commands', () => {
    const cli = fs.readFileSync(path.join(repoRoot, 'deploy/foxrouter.sh'), 'utf8');
    expect(cli).toContain('cloudflare-dns');
    expect(cli).toContain('DNS-only A');
    expect(cli).not.toContain('cmd_tunnel_start');
    expect(cli).not.toContain('cloudflare-auto');
  });
});
