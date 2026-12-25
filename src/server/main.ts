// Voice service entry point (M2). Run from the repository root after `npm run build`:
//   npm run start:local     reads .env.local (Node --env-file), see docs/operations.md
// Invalid configuration exits with code 1 and the failing variable names only.
import { formatConfigError, loadConfig } from "../config/index.js";
import { ConfigError } from "../errors/index.js";
import { errorFields } from "../observability/log.js";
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
  const service = buildService(config, { rootDirectory: process.cwd(), environment: process.env });
  let port: number;
  try {
    port = await service.start();
  } catch (error) {
    service.logger.error("server.start_failed", errorFields(error));
    await service.stop().catch(() => undefined);
    return 1;
  }
  service.logger.info("server.started", { status: "listening", count: port });
  const shutdown = (): void => {
    service.logger.info("server.stopping");
    void service.stop().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return 0;
}

const code = await main();
if (code !== 0) process.exit(code);
