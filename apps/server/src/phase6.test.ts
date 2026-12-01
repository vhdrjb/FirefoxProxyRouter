import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../..');

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-phase6-'));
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

describe('Phase 6 — Hardened Docker Packaging, Ubuntu Installer & CLI Verification', () => {
  it('enforces zero-TUN, cap_drop: ALL, and loopback-only isolation in docker-compose.yml & Dockerfiles', () => {
    const composePath = path.join(repoRoot, 'deploy/docker-compose.yml');
    const coreDockerfile = path.join(repoRoot, 'deploy/Dockerfile.firefox-core');
    const panelDockerfile = path.join(repoRoot, 'deploy/Dockerfile.panel');

    const composeContent = fs.readFileSync(composePath, 'utf8');
    const coreDockerContent = fs.readFileSync(coreDockerfile, 'utf8');
    const panelDockerContent = fs.readFileSync(panelDockerfile, 'utf8');

    // Security invariants on firefox-core service
    expect(composeContent).toContain('firefox-core:');
    expect(composeContent).toContain('cap_drop:\n      - ALL');
    expect(composeContent).toContain('no-new-privileges:true');
    expect(composeContent).toContain('read_only: true');
    expect(composeContent).toContain('127.0.0.1:10810');
    expect(composeContent).toContain('127.0.0.1:10820');

    const nonCommentCompose = composeContent
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');

    // Must NEVER mount /dev/net/tun or grant NET_ADMIN in any service definition
    expect(nonCommentCompose).not.toContain('/dev/net/tun');
    expect(nonCommentCompose).not.toContain('NET_ADMIN');

    // Non-root UIDs in both Dockerfiles
    expect(coreDockerContent).toContain('USER 10001:10001');
    expect(coreDockerContent).toContain('CGO_ENABLED=0');
    expect(panelDockerContent).toContain('USER 10002:10002');
    expect(panelDockerContent).toContain('HEALTHCHECK');
    // cloudflared must be GUARANTEED (a Panel without it can only produce Error 1033):
    // fail-fast version check + .deb fallback instead of a silent `|| true`.
    expect(panelDockerContent).toContain('cloudflared --version');
    expect(panelDockerContent).toContain('cloudflared.deb');
    expect(panelDockerContent).not.toMatch(/-o \/usr\/local\/bin\/cloudflared && chmod \+x \/usr\/local\/bin\/cloudflared \|\| true/);

    // Container Fastify must bind 0.0.0.0 so Docker host 127.0.0.1:3000 port forwarding succeeds,
    // and cloudflared must default to HTTP/2 TLS (--protocol ${CLOUDFLARED_PROTOCOL:-http2}) so UDP/QUIC blocks don't cause Error 1033
    expect(composeContent).toContain('HOST: 0.0.0.0');
    expect(composeContent).toContain('${CLOUDFLARED_PROTOCOL:-http2}');
  });

  it('executes install.sh dry-run across tunnel, cdn_origin_lock, and standard stealth profiles cleanly', () => {
    const installScript = path.join(repoRoot, 'deploy/install.sh');
    const cliScript = path.join(repoRoot, 'deploy/foxrouter.sh');

    // Syntax check both bash scripts
    execFileSync('bash', ['-n', installScript]);
    execFileSync('bash', ['-n', cliScript]);

    // 1. Tunnel Dark Mode dry-run -> binds panel to 127.0.0.1, opens ONLY SSH port
    const tunnelOut = makeTempDir();
    execFileSync('bash', [
      installScript,
      '--dry-run',
      '--firewall-profile',
      'tunnel',
      '--ssh-port',
      '2222',
      '--output-dir',
      tunnelOut,
    ]);

    const envText = fs.readFileSync(path.join(tunnelOut, '.env'), 'utf8');
    expect(envText).toContain('FOXROUTER_BIND_HOST=127.0.0.1');
    expect(envText).toMatch(/FOXROUTER_MASTER_KEY=[0-9a-f]{64}/);

    const bbrText = fs.readFileSync(path.join(tunnelOut, '99-foxrouter-bbr.conf'), 'utf8');
    expect(bbrText).toContain('net.ipv4.tcp_congestion_control = bbr');
    expect(bbrText).toContain('net.core.default_qdisc = fq');

    const tunnelUfw = fs.readFileSync(path.join(tunnelOut, 'ufw-apply.sh'), 'utf8');
    expect(tunnelUfw).toContain("ufw allow 2222/tcp comment 'FoxRouter SSH'");
    expect(tunnelUfw).not.toContain('443/tcp');

    // 2. CDN Origin-Lock dry-run -> restricts 443/tcp strictly to Cloudflare AS13335 CIDRs
    const cdnOut = makeTempDir();
    execFileSync('bash', [
      installScript,
      '--dry-run',
      '--firewall-profile',
      'cdn_origin_lock',
      '--output-dir',
      cdnOut,
    ]);
    const cdnUfw = fs.readFileSync(path.join(cdnOut, 'ufw-apply.sh'), 'utf8');
    expect(cdnUfw).toContain('from 173.245.48.0/20 to any port 443');
    expect(cdnUfw).toContain('from 2606:4700::/32 to any port 443');

    // 3. Standard Direct Public IP/Domain Mode dry-run -> binds 0.0.0.0 & opens panel port
    const stdOut = makeTempDir();
    execFileSync('bash', [
      installScript,
      '--dry-run',
      '--firewall-profile',
      'standard',
      '--panel-port',
      '8443',
      '--public-host',
      'panel.example.com',
      '--output-dir',
      stdOut,
    ]);
    const stdEnv = fs.readFileSync(path.join(stdOut, '.env'), 'utf8');
    expect(stdEnv).toContain('FOXROUTER_BIND_HOST=0.0.0.0');
    expect(stdEnv).toContain('FOXROUTER_PUBLIC_HOST=panel.example.com');
    const stdUfw = fs.readFileSync(path.join(stdOut, 'ufw-apply.sh'), 'utf8');
    expect(stdUfw).toContain("ufw allow 8443/tcp comment 'FoxRouter Panel'");

    // 4. Verify foxrouter CLI --help output includes cloudflare-auto & expose-public
    const helpOut = execFileSync('bash', [cliScript, '--help'], { encoding: 'utf8' });
    expect(helpOut).toContain('cloudflare-auto');
    expect(helpOut).toContain('expose-public');
    expect(helpOut).toContain('tunnel-setup');
    expect(helpOut).toContain('firewall-mode');
    expect(helpOut).toContain('backup');
    expect(helpOut).toContain('delete');
    expect(helpOut).toContain('--purge');
  });

  it('ships a complete delete/uninstall script wired into install.sh and the foxrouter CLI', () => {
    const deleteScript = path.join(repoRoot, 'deploy/delete.sh');
    const uninstallScript = path.join(repoRoot, 'deploy/uninstall.sh');
    const installScript = path.join(repoRoot, 'deploy/install.sh');
    const cliScript = path.join(repoRoot, 'deploy/foxrouter.sh');

    expect(fs.existsSync(deleteScript)).toBe(true);
    expect(fs.existsSync(uninstallScript)).toBe(true);
    // Must be executable so `bash deploy/delete.sh` and repo-installed copies both work.
    expect(fs.statSync(deleteScript).mode & 0o111).toBeTruthy();
    expect(fs.statSync(uninstallScript).mode & 0o111).toBeTruthy();

    const deleteBody = fs.readFileSync(deleteScript, 'utf8');
    // Every artefact of an installation must be covered.
    for (const container of [
      'foxrouter-cloudflared',
      'foxrouter-panel',
      'foxrouter-firefox-core',
      'foxrouter-xui',
    ]) {
      expect(deleteBody).toContain(container);
    }
    for (const volume of ['panel_data', 'firefox_core_data', 'xui_db', 'xui_certs']) {
      expect(deleteBody).toContain(volume);
    }
    expect(deleteBody).toContain('/usr/local/bin/foxrouter');
    expect(deleteBody).toContain('99-foxrouter-bbr.conf');
    expect(deleteBody).toContain('--dry-run');
    expect(deleteBody).toContain('--yes');
    // UFW cleanup must always re-allow SSH before/after deleting rules.
    expect(deleteBody).toContain('ufw allow "${SSH_PORT}/tcp"');

    const installBody = fs.readFileSync(installScript, 'utf8');
    expect(installBody).toContain('--delete');
    expect(installBody).toContain('--uninstall');
    expect(installBody).toContain('--purge');
    expect(installBody).toContain('5) Completely Delete / Uninstall FoxRouter');

    const cliBody = fs.readFileSync(cliScript, 'utf8');
    expect(cliBody).toContain('cmd_delete');
    expect(cliBody).toContain('13) Completely Delete / Uninstall FoxRouter');
    expect(cliBody).toContain('12) Start / Restart Cloudflare Tunnel Connector');
    // 1033 recovery command + non-destructive update guard for dirty compose files
    expect(cliBody).toContain('cmd_tunnel_start');
    expect(cliBody).toContain('tunnel-start|tunnel-restart');
    expect(cliBody).toContain('tunnel-start     (Re)start the cloudflared connector');
    expect(cliBody).toContain("git diff --quiet -- deploy/docker-compose.yml");

    // Dry-run must succeed and must not touch the system.
    const dryOut = execFileSync(
      'bash',
      [deleteScript, '--dry-run', '--install-dir', path.join(repoRoot, 'does-not-exist')],
      { encoding: 'utf8' },
    );
    expect(dryOut).toContain('DRY-RUN complete');
    expect(dryOut).toContain('SSH');

    // install.sh --delete --dry-run must delegate to delete.sh
    const installDry = execFileSync(
      'bash',
      [installScript, '--delete', '--dry-run', '--install-dir', path.join(repoRoot, 'nope')],
      { encoding: 'utf8' },
    );
    expect(installDry).toContain('Complete Delete / Uninstall');
    expect(installDry).toContain('DRY-RUN complete');
  });
});
