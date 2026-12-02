import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NativeEngineStore } from './native-engine-store.js';

function makeInbound() {
  return {
    id: 1,
    remark: 'test inbound',
    tag: 'test-443',
    port: 443,
    protocol: 'vless' as const,
    clients: [
      {
        id: 'uuid',
        inboundId: 1,
        email: 'test@example.test',
        secret: 'uuid',
        subId: 'subscription',
      },
    ],
    rawSettingsJson: '{}',
    rawStreamSettingsJson: '{}',
    rawSniffingJson: '{}',
  };
}

describe('NativeEngineStore', () => {
  it('persists inbound credentials and template across store instances with private file modes', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-engine-'));
    const store = new NativeEngineStore(dataDir);
    store.saveInbounds([makeInbound()]);
    store.saveXrayTemplate('{"outbounds":[]}');

    const reloaded = new NativeEngineStore(dataDir);
    expect(reloaded.listInbounds()[0]?.clients[0]?.id).toBe('uuid');
    expect(reloaded.getXrayTemplate()).toBe('{"outbounds":[]}');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(dataDir, 'native-engine', 'state.json')).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('rejects malformed persisted state rather than silently discarding inbound data', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxrouter-native-engine-bad-'));
    const store = new NativeEngineStore(dataDir);
    fs.writeFileSync(path.join(dataDir, 'native-engine', 'state.json'), '{broken');
    expect(() => store.listInbounds()).toThrow('Could not read native engine state');
  });
});
