import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalNativeEngineRuntime } from './local-native-runtime.js';

function writeFakeEngine(filePath: string): void {
  fs.writeFileSync(
    filePath,
    `#!/usr/bin/env node\nimport fs from 'node:fs';\n` +
      `const args = process.argv.slice(2);\n` +
      `if (args[0] === 'api' && args[1] === 'statsquery') { console.log(JSON.stringify({stat:[{name:'user>>>client@example.test>>>traffic>>>uplink',value:12},{name:'user>>>client@example.test>>>traffic>>>downlink',value:34}]})); process.exit(0); }\n` +
      `if (args[0] === 'api' && args[1] === 'statsgetallonlineusers') { console.log(JSON.stringify({users:['client@example.test']})); process.exit(0); }\n` +
      `const configPath = args.at(-1);\n` +
      `if (!configPath || fs.readFileSync(configPath, 'utf8').includes('reject-config')) process.exit(2);\n` +
      `if (args.includes('-test') && !configPath.endsWith('.json')) { console.error('could not infer config format from extension'); process.exit(2); }\n` +
      `if (args.includes('-test') || args[0] === 'check') process.exit(0);\n` +
      `process.on('SIGTERM', () => process.exit(0));\n` +
      `setInterval(() => {}, 1000);\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(filePath, 0o755);
}

function configs(rejectSingBox = false) {
  return {
    xray: { inbounds: [{ tag: 'xray-in' }], outbounds: [{ tag: 'default' }] },
    singBox: { inbounds: [{ tag: 'singbox-in' }], outbounds: [{ tag: rejectSingBox ? 'reject-config' : 'default' }] },
  } as never;
}

describe('LocalNativeEngineRuntime', () => {
  it('validates configs before starting engines and stops child processes cleanly', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-runtime-'));
    const xrayBinary = path.join(dataDir, 'fake-xray');
    const singBoxBinary = path.join(dataDir, 'fake-sing-box');
    writeFakeEngine(xrayBinary);
    writeFakeEngine(singBoxBinary);

    const runtime = new LocalNativeEngineRuntime({
      dataDir,
      xrayBinary,
      singBoxBinary,
      startupGraceMs: 30,
      stopTimeoutMs: 500,
    });
    await runtime.apply(configs(), true);
    expect(await runtime.getOnlineClients()).toEqual(['client@example.test']);
    expect(await runtime.getClientTrafficDeltas()).toEqual([
      { email: 'client@example.test', upBytes: 12, downBytes: 34 },
    ]);
    await expect(runtime.apply(configs(true), true)).rejects.toThrow('sing-box rejected its generated config');
    await runtime.stop();

    const configDir = path.join(dataDir, 'native-engine', 'runtime');
    expect(JSON.parse(fs.readFileSync(path.join(configDir, 'xray.json'), 'utf8'))).toHaveProperty('inbounds');
    expect(JSON.parse(fs.readFileSync(path.join(configDir, 'sing-box.json'), 'utf8'))).toHaveProperty('inbounds');
  });
});
