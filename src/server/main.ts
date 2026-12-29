// Voice service entry point (M2). Run from the repository root after `npm run build`:
//   npm run start:local     reads .env.local (Node --env-file), see docs/operations.md
// Invalid configuration exits with code 1 and the failing variable names only.
import { formatConfigError, loadConfig } from "../config/index.js";
import { ConfigError } from "../errors/index.js";
import { errorFields } from "../observability/log.js";
import { startMetricsExport } from "../observability/metrics.js";
import { startTraceExport } from "../observability/trace.js";
import { buildService } from "./service.js";

async function main(): Promise<number> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(error instanceof ConfigError ? `${formatConfigError(error)}\n` : "SV-STARTUP-001 Startup failed.\n");
    return 1;
  }
  if (config.tenantSecretPrefixes.size === 0) {
    process.stderr.write("SV-STARTUP-002 SENTINEL_TENANT_SECRET_PREFIXES is empty: no tenant can read its secrets.\n");
    return 1;
  }
  // Lifecycle spans (T-053, decision 0018): exported only when an OTLP endpoint is set; otherwise not recorded.
  const traces = startTraceExport(process.env);
  // Metrics (T-054, decision 0019): scrape endpoint on 127.0.0.1 only when SENTINEL_METRICS_PORT is set. Started
  // before buildService, because the metrics API has no proxy for a provider registered later.
  let meters;
  try {
    meters = await startMetricsExport(process.env);
  } catch (error) {
    process.stderr.write(error instanceof RangeError ? `SV-STARTUP-003 ${error.message}.\n` : "SV-STARTUP-003 Metrics endpoint could not start.\n");
    await traces?.shutdown().catch(() => undefined);
    return 1;
  }
  const service = buildService(config, { rootDirectory: process.cwd(), environment: process.env });
  let port: number;
  try {
    port = await service.start();
  } catch (error) {
    service.logger.error("server.start_failed", errorFields(error));
    await service.stop().catch(() => undefined);
    await traces?.shutdown().catch(() => undefined);
    await meters?.shutdown().catch(() => undefined);
    return 1;
  }
  service.logger.info("server.started", { status: "listening", count: port });
  service.logger.info("trace.export", { status: traces === undefined ? "off" : "otlp" });
  service.logger.info("metrics.export", { status: meters === undefined ? "off" : "prometheus_loopback" });
  const shutdown = (): void => {
    service.logger.info("server.stopping");
    void service
      .stop()
      .then(() => Promise.all([traces?.shutdown(), meters?.shutdown()]))
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return 0;
}

const code = await main();
if (code !== 0) process.exit(code);
