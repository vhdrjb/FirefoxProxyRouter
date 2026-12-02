import fs from 'node:fs';
import path from 'node:path';
import { V2RayInboundSchema, type V2RayInbound } from '@foxrouter/shared';

interface PersistedNativeEngineState {
  version: 1;
  inbounds: V2RayInbound[];
  xrayTemplateJson: string;
}

const EMPTY_STATE: PersistedNativeEngineState = {
  version: 1,
  inbounds: [],
  xrayTemplateJson: '{}',
};

/** Private, atomic persistence for native-engine inbound configuration. */
export class NativeEngineStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    const engineDir = path.join(dataDir, 'native-engine');
    fs.mkdirSync(engineDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(engineDir, 0o700);
    } catch {
      // Some filesystems do not implement POSIX modes.
    }
    this.filePath = path.join(engineDir, 'state.json');
    if (!fs.existsSync(this.filePath)) this.writeState(EMPTY_STATE);
  }

  listInbounds(): V2RayInbound[] {
    return this.readState().inbounds.map((inbound) => structuredClone(inbound));
  }

  getInbound(id: number): V2RayInbound | null {
    const inbound = this.readState().inbounds.find((candidate) => candidate.id === id);
    return inbound ? structuredClone(inbound) : null;
  }

  saveInbounds(inbounds: V2RayInbound[]): void {
    const current = this.readState();
    this.writeState({ ...current, inbounds: inbounds.map((inbound) => V2RayInboundSchema.parse(inbound)) });
  }

  getXrayTemplate(): string {
    return this.readState().xrayTemplateJson;
  }

  saveXrayTemplate(templateJson: string): void {
    const parsed: unknown = JSON.parse(templateJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Xray template must be a JSON object');
    }
    const current = this.readState();
    this.writeState({ ...current, xrayTemplateJson: templateJson });
  }

  private readState(): PersistedNativeEngineState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
    } catch (err) {
      throw new Error(`Could not read native engine state: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Native engine state file must contain a JSON object');
    }
    const state = parsed as Partial<PersistedNativeEngineState>;
    if (state.version !== 1 || !Array.isArray(state.inbounds) || typeof state.xrayTemplateJson !== 'string') {
      throw new Error('Native engine state has an unsupported or malformed version');
    }
    return {
      version: 1,
      inbounds: state.inbounds.map((inbound) => V2RayInboundSchema.parse(inbound)),
      xrayTemplateJson: state.xrayTemplateJson,
    };
  }

  private writeState(state: PersistedNativeEngineState): void {
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
      fs.renameSync(tempPath, this.filePath);
      fs.chmodSync(this.filePath, 0o600);
    } catch (err) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Preserve the original write error.
      }
      throw err;
    }
  }
}
