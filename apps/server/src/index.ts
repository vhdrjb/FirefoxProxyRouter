import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import {
  FirefoxCoreBridge,
  FirefoxCoreBridgeOptions,
} from './bridges/firefox-core.bridge.js';
import {
  InboundEngineBridge,
  ThreeXUiBridge,
  ThreeXUiBridgeOptions,
} from './bridges/threexui.bridge.js';
import { NativeEngineBridge, type NativeEngineBridgeOptions } from './bridges/native-engine.bridge.js';
import { LocalNativeEngineRuntime } from './engine/local-native-runtime.js';
import {
  CloudflareApiOptions,
  CloudflareApiService,
} from './cloudflare/cloudflare-api.service.js';
import { CloudflareDnsService } from './cloudflare/cloudflare-dns.service.js';
import {
  BootstrapCredentialsResult,
  bootstrapDefaults,
  createDatabaseContext,
  DatabaseContext,
  InitDatabaseOptions,
  SettingsRepository,
} from './db/index.js';
import { TelemetryCollector } from './engine/telemetry.js';
import { seedInteractiveDemoEnvironment } from './engine/demo-seeder.js';
import { WiseSwitcherSupervisor } from './engine/wise-switcher.js';
import { XuiMigrationExecutor } from './importer/migration-executor.js';
import { registerMigrationAndCloudflareRoutes } from './routes/migration-cloudflare.routes.js';
import { registerPanelApiRoutes } from './routes/panel-api.routes.js';
import { registerSubscriptionRoutes } from './routes/subscription.routes.js';

export interface CreateServerOptions extends InitDatabaseOptions {
  coreOptions?: FirefoxCoreBridgeOptions;
  threeXUiOptions?: ThreeXUiBridgeOptions;
  nativeEngineOptions?: Partial<Omit<NativeEngineBridgeOptions, 'dataDir' | 'runtime'>>;
  cloudflareOptions?: CloudflareApiOptions;
  enableBackgroundLoops?: boolean;
}

export interface ServerInstance {
  app: FastifyInstance;
  dbContext: DatabaseContext;
  settingsRepo: SettingsRepository;
  coreBridge: FirefoxCoreBridge;
  threeXUiBridge: InboundEngineBridge;
  wiseSwitcher: WiseSwitcherSupervisor;
  telemetry: TelemetryCollector;
  migrationExecutor: XuiMigrationExecutor;
  cfApi: CloudflareApiService;
  cloudflareDnsService: CloudflareDnsService;
  bootInfo: BootstrapCredentialsResult;
}

export async function createServer(
  options: CreateServerOptions = {},
): Promise<ServerInstance> {
  const dbContext = createDatabaseContext(options);
  const bootInfo = await bootstrapDefaults(dbContext);
  const settingsRepo = new SettingsRepository(dbContext);

  const coreBridge = new FirefoxCoreBridge(options.coreOptions);
  const useLegacy3xUi =
    process.env.NODE_ENV === 'test' ||
    options.threeXUiOptions !== undefined ||
    process.env.FOXROUTER_INBOUND_ENGINE === '3x-ui';
  const threeXUiBridge: InboundEngineBridge = useLegacy3xUi
    ? new ThreeXUiBridge(options.threeXUiOptions)
    : new NativeEngineBridge({
        dataDir: dbContext.dataDir,
        ...options.nativeEngineOptions,
        runtime: new LocalNativeEngineRuntime({ dataDir: dbContext.dataDir }),
        simulationMode: false,
      });
  const wiseSwitcher = new WiseSwitcherSupervisor(dbContext, settingsRepo, coreBridge);
  const telemetry = new TelemetryCollector(
    dbContext,
    coreBridge,
    threeXUiBridge,
    wiseSwitcher,
  );
  const migrationExecutor = new XuiMigrationExecutor(
    dbContext,
    settingsRepo,
    threeXUiBridge,
  );
  const cfApi = new CloudflareApiService(options.cloudflareOptions);
  const cloudflareDnsService = new CloudflareDnsService(dbContext, cfApi);

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(cookie, {
    secret: dbContext.masterKey.toString('hex'),
  });

  await app.register(multipart, {
    limits: {
      fileSize: 128 * 1024 * 1024, // Up to 128 MiB for large x-ui.db or .zip backups
    },
  });

  if (bootInfo.generatedInitialPassword && process.env.NODE_ENV !== 'test') {
    app.log.info(
      `First-boot admin initialized -> username="${bootInfo.adminUsername}" initialPassword="${bootInfo.generatedInitialPassword}"`,
    );
  }

  app.get('/api/health', async () => {
    const policy = settingsRepo.getWiseSwitchPolicy();
    const portPolicy = settingsRepo.getNonWebPortPolicy();
    const cfStatus = await cloudflareDnsService.getStatus();
    return {
      ok: true,
      service: 'foxrouter-server',
      version: '0.4.0',
      wiseSwitchStrategy: policy.strategy,
      wiseSwitchThresholdPercent: policy.thresholdPercent,
      nonWebPortMode: portPolicy.mode,
      cloudflareMode: cfStatus.mode,
    };
  });

  await registerPanelApiRoutes(app, {
    dbContext,
    settingsRepo,
    coreBridge,
    threeXUiBridge,
    wiseSwitcher,
    telemetry,
  });

  await registerMigrationAndCloudflareRoutes(app, {
    dbContext,
    migrationExecutor,
    cfApi,
    cloudflareDnsService,
  });

  await registerSubscriptionRoutes(app, {
    dbContext,
    threeXUiBridge,
  });

  // Serve built React SPA assets in unified production / preview mode
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const webDistPath =
    process.env.FOXROUTER_WEB_DIST ??
    path.resolve(currentDir, '../../web/dist');

  if (fs.existsSync(path.join(webDistPath, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDistPath,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler(async (req, reply) => {
      if (
        req.url.startsWith('/api/') ||
        req.url.startsWith('/sub/') ||
        req.url.startsWith('/sub_json/')
      ) {
        return reply.code(404).send({ error: 'Endpoint not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  let stopDemoWave: (() => void) | null = null;
  if (process.env.FOXROUTER_DEMO_SEED === '1') {
    stopDemoWave = await seedInteractiveDemoEnvironment({
      coreBridge,
      threeXUiBridge,
      wiseSwitcher,
      telemetry,
      cloudflareDnsService,
    });
  }

  const startLoops = options.enableBackgroundLoops ?? process.env.NODE_ENV !== 'test';
  if (startLoops) {
    threeXUiBridge.start?.().catch(() => {
      // The panel remains manageable if an engine cannot start; runtime health is reported separately.
    });
    coreBridge
      .updateNetworkBypass(settingsRepo.getNetworkBypassConfig())
      .catch(() => {
        // Core may still be warming up on container start
      });
    cloudflareDnsService.syncSavedDns().catch(() => {
      // Preserve panel startup if Cloudflare DNS API is temporarily unavailable.
    });
    threeXUiBridge.exposeLegacyLoopbackInbounds().catch(() => {
      // A temporary 3x-ui outage must not block panel startup.
    });
    wiseSwitcher.start(3000);
    telemetry.start(2000);
  }

  app.addHook('onClose', async () => {
    if (stopDemoWave) stopDemoWave();
    wiseSwitcher.stop();
    telemetry.stop();
    await threeXUiBridge.close?.();
    dbContext.close();
  });

  return {
    app,
    dbContext,
    settingsRepo,
    coreBridge,
    threeXUiBridge,
    wiseSwitcher,
    telemetry,
    migrationExecutor,
    cfApi,
    cloudflareDnsService,
    bootInfo,
  };
}

export * from './bridges/firefox-core.bridge.js';
export * from './bridges/threexui.bridge.js';
export * from './bridges/native-engine.bridge.js';
export * from './cloudflare/cloudflare-api.service.js';
export * from './cloudflare/cloudflare-dns.service.js';
export * from './engine/wise-switcher.js';
export * from './engine/xray-routing-compiler.js';
export * from './engine/xray-config-compiler.js';
export * from './engine/protocol-engines.js';
export * from './engine/telemetry.js';
export * from './importer/xui-sqlite-parser.js';
export * from './importer/readiness-analyzer.js';
export * from './importer/migration-executor.js';
export * from './v2ray/link-generator.js';

const isMainModule =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMainModule) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '0.0.0.0';

  createServer()
    .then(async ({ app }) => {
      await app.listen({ port, host });
    })
    .catch((err: unknown) => {
      console.error('Failed to start FoxRouter server:', err);
      process.exit(1);
    });
}
