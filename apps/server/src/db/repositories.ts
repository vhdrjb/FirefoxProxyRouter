import { eq } from 'drizzle-orm';
import {
  NetworkBypassConfig,
  NetworkBypassConfigSchema,
  NonWebPortPolicy,
  NonWebPortPolicySchema,
  WiseSwitchPolicy,
  WiseSwitchPolicySchema,
} from '@foxrouter/shared';
import type { DatabaseContext } from './client.js';
import { systemSettings } from './schema.js';

export class SettingsRepository {
  constructor(private readonly ctx: DatabaseContext) {}

  getWiseSwitchPolicy(): WiseSwitchPolicy {
    const policy = this.readValidated('wise_switch_policy', WiseSwitchPolicySchema, {});

    // Upgrade the exact pre-capacity-only defaults, but preserve any user-customized policy.
    // Existing installs persist seeded defaults in SQLite, so schema defaults alone are not enough.
    const migrationMarker = this.ctx.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'wise_switch_capacity_default_migrated'))
      .get();
    const matchesLegacyDefaults =
      !migrationMarker &&
      policy.strategy === 'waterfall' &&
      policy.thresholdPercent === 94 &&
      policy.balancedRotationGb === 5 &&
      policy.autoRecoverOnReset &&
      policy.allowLastAccountTo100Percent &&
      policy.lowPoolAlertGb === 20 &&
      policy.cooldownMinutesOnTransientError === 15;
    if (matchesLegacyDefaults) {
      const upgraded = WiseSwitchPolicySchema.parse({});
      this.upsertJson('wise_switch_policy', upgraded);
      this.upsertJson('wise_switch_capacity_default_migrated', true);
      return upgraded;
    }

    return policy;
  }

  saveWiseSwitchPolicy(input: WiseSwitchPolicy): WiseSwitchPolicy {
    const validated = WiseSwitchPolicySchema.parse(input);
    this.upsertJson('wise_switch_policy', validated);
    this.upsertJson('wise_switch_capacity_default_migrated', true);
    return validated;
  }

  getNonWebPortPolicy(): NonWebPortPolicy {
    return this.readValidated('non_web_port_policy', NonWebPortPolicySchema, {});
  }

  saveNonWebPortPolicy(input: NonWebPortPolicy): NonWebPortPolicy {
    const validated = NonWebPortPolicySchema.parse(input);
    this.upsertJson('non_web_port_policy', validated);
    return validated;
  }

  getNetworkBypassConfig(): NetworkBypassConfig {
    return this.readValidated('network_bypass_config', NetworkBypassConfigSchema, {});
  }

  saveNetworkBypassConfig(input: NetworkBypassConfig): NetworkBypassConfig {
    const validated = NetworkBypassConfigSchema.parse(input);
    this.upsertJson('network_bypass_config', validated);
    return validated;
  }

  private readValidated<T>(
    key: string,
    schema: { parse: (val: unknown) => T },
    fallback: unknown,
  ): T {
    const row = this.ctx.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, key))
      .get();

    if (!row) {
      return schema.parse(fallback);
    }
    const parsedJson: unknown = JSON.parse(row.valueJson);
    return schema.parse(parsedJson);
  }

  private upsertJson(key: string, value: unknown): void {
    const nowIso = new Date().toISOString();
    const serialized = JSON.stringify(value);

    this.ctx.db
      .insert(systemSettings)
      .values({
        key,
        valueJson: serialized,
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: {
          valueJson: serialized,
          updatedAt: nowIso,
        },
      })
      .run();
  }
}
