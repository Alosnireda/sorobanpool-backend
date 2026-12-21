import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app/app.module.js';
import { configureHttp } from './app/http-setup.js';
import { buildServices } from './app/services.js';
import { loadDeployments } from './chain/deployments.js';
import { loadEnv } from './config/env.js';
import { createPrisma, ReadReplicaClient } from './persistence/prisma-stores.js';
import { installShutdown } from './app/shutdown.js';
import { closeRedis } from './health/redis.js';
import { Metrics } from './observability/metrics.js';
import { createFailoverRpcServer } from './chain/rpc-pool.js';
import { startDailyReconcile, startFxRefresh, startIndexer, startKeeper, startMaintenance, startNotifier, startTtlKeeper, type Runner } from './workers/runners.js';
import { initializeTracing, instrumentRpcServer } from './observability/tracing.js';
import { validateEventRegistry } from './indexer/decode.js';
import { KNOWN_EVENTS } from './indexer/projector.js';
import eventArtifacts from './chain/artifacts/events.json' with { type: 'json' };

/** Loads `.env` for local development (Node's built-in parser). Shell variables win; production injects env directly. */
function loadDotEnv(file = '.env'): void {
  if (process.env.NODE_ENV !== 'production' && existsSync(file)) process.loadEnvFile(file);
}

async function bootstrap(): Promise<void> {
  loadDotEnv();
  const env = loadEnv();
  // Before anything starts: a contract version with events the decoder does not know is flagged, or refused in strict mode (#261).
  validateEventRegistry(eventArtifacts, KNOWN_EVENTS, { strict: env.EVENT_REGISTRY_STRICT });
  const tracing = await initializeTracing(env.OTEL_EXPORTER_OTLP_ENDPOINT, env.ROLE);
  const prisma = createPrisma(env.DATABASE_URL, env.DB_POOL_MAX, tracing?.tracer, env.SLOW_QUERY_THRESHOLD_MS);
  const replicaPrisma = env.DATABASE_REPLICA_URL
    ? createPrisma(env.DATABASE_REPLICA_URL, env.DB_POOL_MAX, tracing?.tracer, env.SLOW_QUERY_THRESHOLD_MS)
    : null;
  const replica = new ReadReplicaClient(replicaPrisma, 30_000, (err) => {
    console.warn(JSON.stringify({ msg: 'replica_fallback', error: err instanceof Error ? err.message : String(err) }));
  });
  const metrics = new Metrics();
  const services = buildServices(env, prisma, loadDeployments(env.DEPLOYMENTS_FILE), {
    tracer: tracing?.tracer, metrics, onAttestorSpike: () => metrics.inc('attestor_spike_alerts_total'), replica,
  });

  const runners: Runner[] = [];
  if (env.ROLE === 'indexer' || env.INDEXER_EMBEDDED) {
    runners.push(startIndexer(services, createFailoverRpcServer(env.RPC_URL, { tracer: tracing?.tracer, metrics }), 5000, metrics).runner);
    console.log('indexer started');
  }
  if (env.ROLE === 'worker' || env.KEEPER_EMBEDDED) {
    runners.push(startKeeper(services), startTtlKeeper(services), startMaintenance(services), startNotifier(services), startFxRefresh(services), startDailyReconcile(services));
    console.log('keeper started');
  }
  const disconnect = () => Promise.all([prisma.$disconnect(), replica.disconnect()]).then(() => undefined);
  if (env.ROLE !== 'api') {
    installShutdown({ runners, disconnect, closeRedis, shutdownTracing: tracing?.shutdown });
    return;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(services, metrics), { bodyParser: false });
  configureHttp(app, env, { tracer: tracing?.tracer });
  // SIGTERM: stop accepting requests and drain in-flight ones, stop schedulers, then close the database and Redis (#145).
  installShutdown({ closeHttp: () => app.close(), runners, disconnect, closeRedis, shutdownTracing: tracing?.shutdown });
  await app.listen(env.PORT);
  console.log(`api listening on :${env.PORT}`);
}

void bootstrap();
