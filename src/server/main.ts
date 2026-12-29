// Voice service entry point (M2). Run from the repository root after `npm run build`:
//   npm run start:local     reads .env.local (Node --env-file), see docs/operations.md
// Invalid configuration exits with code 1 and the failing variable names only.
import { formatConfigError, loadConfig } from "../config/index.js";
import { ConfigError } from "../errors/index.js";
import { errorFields } from "../observability/log.js";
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
  const service = buildService(config, { rootDirectory: process.cwd(), environment: process.env });
  let port: number;
  try {
    port = await service.start();
  } catch (error) {
    service.logger.error("server.start_failed", errorFields(error));
    await service.stop().catch(() => undefined);
    await traces?.shutdown().catch(() => undefined);
    return 1;
  }
  service.logger.info("server.started", { status: "listening", count: port });
  service.logger.info("trace.export", { status: traces === undefined ? "off" : "otlp" });
  const shutdown = (): void => {
    service.logger.info("server.stopping");
    void service
      .stop()
      .then(() => traces?.shutdown())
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
