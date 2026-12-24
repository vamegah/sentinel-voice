// Startup entry point (T-010). At this milestone it only validates configuration; the TAC server is
// wired in M2 (T-031). Invalid configuration ends the process with exit code 1 and a list of the
// failing fields, without a stack trace and without configured values.
import { fileURLToPath } from "node:url";
import { loadConfig, formatConfigError, type AppConfig, type Environment } from "./config/index.js";
import { ConfigError } from "./errors/index.js";

export interface StartupResult {
  readonly exitCode: number;
  readonly config?: AppConfig;
}

export interface OutputStream {
  write(text: string): unknown;
}

export function startup(environment: Environment, stderr: OutputStream): StartupResult {
  try {
    return { exitCode: 0, config: loadConfig(environment) };
  } catch (error) {
    if (error instanceof ConfigError) {
      stderr.write(`${formatConfigError(error)}\n`);
      return { exitCode: 1 };
    }
    stderr.write("SV-STARTUP-001 Startup failed.\n");
    return { exitCode: 1 };
  }
}

const isMainModule = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMainModule) {
  const result = startup(process.env, process.stderr);
  process.exitCode = result.exitCode;
}
