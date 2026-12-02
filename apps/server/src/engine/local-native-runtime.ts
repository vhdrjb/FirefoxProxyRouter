import fs from 'node:fs';
import path from 'node:path';
import { createConnection } from 'node:net';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { ClientTrafficDelta, NativeEngineConfigs, NativeEngineRuntime } from '../bridges/native-engine.bridge.js';
import type { StreamTransport } from '@foxrouter/shared';

const execFileAsync = promisify(execFile);
const MAX_ENGINE_LOG_BYTES = 1024 * 1024;
const MAX_ENGINE_LOG_TAIL_BYTES = 64 * 1024;

export interface LocalNativeRuntimeOptions {
  dataDir: string;
  xrayBinary?: string;
  singBoxBinary?: string;
  startupGraceMs?: number;
  stopTimeoutMs?: number;
}

type RuntimeKind = 'xray' | 'sing-box';

/** Runs the native protocol engines as supervised child processes in the panel's host network namespace. */
export class LocalNativeEngineRuntime implements NativeEngineRuntime {
  private readonly configDir: string;
  private readonly binaries: Record<RuntimeKind, string>;
  private readonly startupGraceMs: number;
  private readonly stopTimeoutMs: number;
  private readonly children = new Map<RuntimeKind, ChildProcess>();
  private applyQueue: Promise<void> = Promise.resolve();

  constructor(options: LocalNativeRuntimeOptions) {
    this.configDir = path.join(options.dataDir, 'native-engine', 'runtime');
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    this.binaries = {
      xray: options.xrayBinary ?? process.env.XRAY_BIN ?? '/usr/local/bin/xray',
      'sing-box': options.singBoxBinary ?? process.env.SINGBOX_BIN ?? '/usr/local/bin/sing-box',
    };
    this.startupGraceMs = options.startupGraceMs ?? 350;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
  }

  apply(configs: NativeEngineConfigs, restart: boolean): Promise<void> {
    const operation = this.applyQueue.then(() => this.applyNow(configs, restart));
    this.applyQueue = operation.catch(() => undefined);
    return operation;
  }

  restart(configs: NativeEngineConfigs): Promise<void> {
    return this.apply(configs, true);
  }

  async stop(): Promise<void> {
    await this.applyQueue;
    await Promise.all([this.stopOne('xray'), this.stopOne('sing-box')]);
  }

  async getOnlineClients(): Promise<string[]> {
    if (!this.children.has('xray')) return [];
    try {
      const { stdout } = await execFileAsync(this.binaries.xray, [
        'api', 'statsgetallonlineusers', '--server=127.0.0.1:10085',
      ], { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
      const response = JSON.parse(stdout) as { users?: unknown };
      return Array.isArray(response.users)
        ? response.users.filter((user): user is string => typeof user === 'string')
        : [];
    } catch {
      return [];
    }
  }

  async getClientTrafficDeltas(): Promise<ClientTrafficDelta[]> {
    if (!this.children.has('xray')) return [];
    try {
      const { stdout } = await execFileAsync(this.binaries.xray, [
        'api', 'statsquery', '--server=127.0.0.1:10085', '--pattern=user>>>', '--reset',
      ], { encoding: 'utf8', timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
      const response = JSON.parse(stdout) as { stat?: Array<{ name?: unknown; value?: unknown }> };
      const byEmail = new Map<string, ClientTrafficDelta>();
      for (const stat of response.stat ?? []) {
        if (typeof stat.name !== 'string') continue;
        const match = /^user>>>(.+)>>>traffic>>>(uplink|downlink)$/.exec(stat.name);
        if (!match) continue;
        const value = Number(stat.value ?? 0);
        if (!Number.isFinite(value) || value <= 0) continue;
        const email = match[1]!;
        const item = byEmail.get(email) ?? { email, upBytes: 0, downBytes: 0 };
        if (match[2] === 'uplink') item.upBytes += value;
        else item.downBytes += value;
        byEmail.set(email, item);
      }
      return [...byEmail.values()];
    } catch {
      return [];
    }
  }

  async diagnose(
    kind: RuntimeKind,
    listen: string,
    port: number,
    transport: StreamTransport,
  ): Promise<{
    processRunning: boolean;
    probe: {
      supported: boolean;
      kind: 'tcp' | 'none';
      endpoint: string | null;
      ok: boolean | null;
      error: string | null;
      note: string;
    };
    logs: string;
  }> {
    const child = this.children.get(kind);
    const processRunning = Boolean(child && child.exitCode === null && child.signalCode === null);
    const isUdpTransport = transport === 'quic' || transport === 'kcp';
    let probe: {
      supported: boolean;
      kind: 'tcp' | 'none';
      endpoint: string | null;
      ok: boolean | null;
      error: string | null;
      note: string;
    };

    if (isUdpTransport) {
      probe = {
        supported: false,
        kind: 'none',
        endpoint: null,
        ok: null,
        error: null,
        note: `${transport.toUpperCase()} uses UDP; this local TCP probe does not test UDP handshakes.`,
      };
    } else {
      const probeHost = listen === '0.0.0.0' ? '127.0.0.1' : listen === '::' ? '::1' : listen;
      const endpointHost = probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
      const endpoint = `${endpointHost}:${port}`;
      const result = await this.probeTcp(probeHost, port);
      probe = {
        supported: true,
        kind: 'tcp',
        endpoint,
        ok: result.ok,
        error: result.error,
        note: 'This checks the listener from inside the VPS only; it cannot verify external routing or provider firewalls.',
      };
    }

    return { processRunning, probe, logs: this.readEngineLogs(kind) };
  }

  private probeTcp(host: string, port: number): Promise<{ ok: boolean; error: string | null }> {
    return new Promise((resolve) => {
      const socket = createConnection({ host, port });
      let settled = false;
      const finish = (ok: boolean, error: string | null) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ ok, error });
      };
      socket.setTimeout(1500, () => finish(false, 'Connection timed out'));
      socket.once('connect', () => finish(true, null));
      socket.once('error', (error: NodeJS.ErrnoException) =>
        finish(false, `${error.code ?? 'ERROR'}: ${error.message}`),
      );
    });
  }

  private engineLogPath(kind: RuntimeKind): string {
    return path.join(this.configDir, `${kind}.log`);
  }

  private appendEngineLog(kind: RuntimeKind, source: string, value: string | Buffer): void {
    const text = value.toString().trimEnd();
    if (!text) return;
    const entry = `${new Date().toISOString()} [${source}] ${text}\n`;
    const filePath = this.engineLogPath(kind);
    try {
      const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath) : Buffer.alloc(0);
      const entryBuffer = Buffer.from(entry);
      const combined = Buffer.concat([existing, entryBuffer]);
      const trimmed = combined.length > MAX_ENGINE_LOG_BYTES
        ? combined.subarray(combined.length - MAX_ENGINE_LOG_BYTES)
        : combined;
      fs.writeFileSync(filePath, trimmed, { mode: 0o600 });
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Logging must never interfere with listener lifecycle or configuration sync.
    }
  }

  private readEngineLogs(kind: RuntimeKind): string {
    const filePath = this.engineLogPath(kind);
    try {
      const content = fs.readFileSync(filePath);
      return content.subarray(-MAX_ENGINE_LOG_TAIL_BYTES).toString('utf8').trim() || 'No engine output captured yet.';
    } catch {
      return 'No engine output captured yet.';
    }
  }

  private async applyNow(configs: NativeEngineConfigs, restart: boolean): Promise<void> {
    const xrayConfig = `${JSON.stringify(configs.xray, null, 2)}\n`;
    const singBoxConfig = `${JSON.stringify(configs.singBox, null, 2)}\n`;
    const staged = new Map<RuntimeKind, string>();
    staged.set('xray', this.stageConfig('xray', xrayConfig));
    staged.set('sing-box', this.stageConfig('sing-box', singBoxConfig));

    // Validate both outputs before stopping either live process.
    try {
      this.validate('xray', staged.get('xray')!);
      if (configs.singBox.inbounds.length > 0) this.validate('sing-box', staged.get('sing-box')!);
    } catch (err) {
      for (const tempPath of staged.values()) fs.rmSync(tempPath, { force: true });
      throw err;
    }

    const previous = new Map<RuntimeKind, Buffer | null>();
    for (const kind of ['xray', 'sing-box'] as const) {
      const finalPath = this.configPath(kind);
      previous.set(kind, fs.existsSync(finalPath) ? fs.readFileSync(finalPath) : null);
    }

    for (const kind of ['xray', 'sing-box'] as const) {
      fs.renameSync(staged.get(kind)!, this.configPath(kind));
      fs.chmodSync(this.configPath(kind), 0o600);
    }

    if (!restart) return;

    try {
      await Promise.all([this.stopOne('xray'), this.stopOne('sing-box')]);
      if (configs.xray.inbounds.length > 0) await this.startOne('xray');
      if (configs.singBox.inbounds.length > 0) await this.startOne('sing-box');
    } catch (err) {
      await Promise.all([this.stopOne('xray'), this.stopOne('sing-box')]);
      for (const kind of ['xray', 'sing-box'] as const) {
        const old = previous.get(kind);
        if (old) fs.writeFileSync(this.configPath(kind), old, { mode: 0o600 });
        else fs.rmSync(this.configPath(kind), { force: true });
      }
      if (previous.get('xray')) await this.startOne('xray').catch(() => undefined);
      if (previous.get('sing-box')) await this.startOne('sing-box').catch(() => undefined);
      throw err;
    }
  }

  private stageConfig(kind: RuntimeKind, content: string): string {
    const finalPath = this.configPath(kind);
    // Both engines infer config format from the file extension. Keep staged JSON files
    // suffixed with .json so validation works before they are atomically renamed.
    const tempPath = `${finalPath}.${process.pid}.${Date.now()}.json`;
    fs.writeFileSync(tempPath, content, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tempPath, 0o600);
    return tempPath;
  }

  private validate(kind: RuntimeKind, configPath: string): void {
    const args = kind === 'xray'
      ? ['run', '-test', '-config', configPath]
      : ['check', '-c', configPath];
    const result = spawnSync(this.binaries[kind], args, {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error) {
      this.appendEngineLog(kind, 'validation', result.error.message);
      throw new Error(`${kind} config validation could not run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().slice(-3000);
      this.appendEngineLog(kind, 'validation', detail || `validator exited with status ${result.status}`);
      throw new Error(`${kind} rejected its generated config${detail ? `: ${detail}` : ''}`);
    }
  }

  private async startOne(kind: RuntimeKind): Promise<void> {
    const child = spawn(this.binaries[kind], this.runArgs(kind), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: this.configDir,
      },
    });
    child.stdout?.on('data', (chunk: Buffer) => this.appendEngineLog(kind, 'stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.appendEngineLog(kind, 'stderr', chunk));
    this.appendEngineLog(kind, 'supervisor', `Starting ${kind} with ${this.runArgs(kind).join(' ')}`);
    this.children.set(kind, child);
    child.once('exit', () => {
      if (this.children.get(kind) === child) this.children.delete(kind);
    });
    const startupError = await new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (message: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('error', onError);
        child.off('exit', onExit);
        resolve(message);
      };
      const onError = (error: Error) => finish(error.message);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        finish(`${kind} exited during startup (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
      const timer = setTimeout(() => finish(null), this.startupGraceMs);
      child.once('error', onError);
      child.once('exit', onExit);
    });
    if (startupError) {
      this.children.delete(kind);
      this.appendEngineLog(kind, 'supervisor', startupError);
      throw new Error(startupError);
    }
  }

  private async stopOne(kind: RuntimeKind): Promise<void> {
    const child = this.children.get(kind);
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      this.children.delete(kind);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, this.stopTimeoutMs);
      const finish = () => {
        clearTimeout(timer);
        this.children.delete(kind);
        resolve();
      };
      child.once('exit', finish);
      child.kill('SIGTERM');
    });
  }

  private configPath(kind: RuntimeKind): string {
    return path.join(this.configDir, kind === 'xray' ? 'xray.json' : 'sing-box.json');
  }

  private runArgs(kind: RuntimeKind): string[] {
    const config = this.configPath(kind);
    return kind === 'xray' ? ['run', '-config', config] : ['run', '-c', config];
  }
}
