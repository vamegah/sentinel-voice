// Checks a production env file against deploy/aws/env.production.example before the deploy job copies it to the
// instance (lesson from CrisisLine's first deploy: incomplete settings went out as they were). Node built-ins only,
// so it runs on the GitHub runner without installing anything:
//   node deploy/aws/check-env.mjs <env file> <template>
// Rules: every line is empty, a comment, or KEY=value; every key in the template is present once with a non-empty
// value; no value keeps a template placeholder (<...>) or contains spaces, quotes or a carriage return. Messages name
// keys and line numbers only, never values.
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const keyPattern = /^[A-Z][A-Z0-9_]*$/;

/** Keys of KEY=value lines in a template. */
export function templateKeys(template) {
  return template
    .split("\n")
    .map((line) => line.replace(/\r$/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.slice(0, line.indexOf("=")))
    .filter((key) => keyPattern.test(key));
}

/** Problems in an env file; an empty list means it may be deployed. */
export function checkEnv(envText, template) {
  const problems = [];
  const seen = new Map();
  envText.split("\n").forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.endsWith("\r")) problems.push(`line ${String(lineNo)}: carriage return`);
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "" || line.trimStart().startsWith("#")) return;
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq) : "";
    if (!keyPattern.test(key)) {
      problems.push(`line ${String(lineNo)}: not a KEY=value line`);
      return;
    }
    const value = line.slice(eq + 1);
    if (seen.has(key)) problems.push(`${key}: set twice (lines ${String(seen.get(key))} and ${String(lineNo)})`);
    seen.set(key, lineNo);
    if (value === "") problems.push(`${key}: empty value`);
    else if (/[<>]/.test(value)) problems.push(`${key}: still a template placeholder`);
    else if (/[\s"'`]/.test(value)) problems.push(`${key}: value contains a space or a quote`);
  });
  for (const key of templateKeys(template)) if (!seen.has(key)) problems.push(`${key}: missing`);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [envPath, templatePath] = process.argv.slice(2);
  if (envPath === undefined || templatePath === undefined) {
    process.stderr.write("usage: node deploy/aws/check-env.mjs <env file> <template>\n");
    process.exit(2);
  }
  const problems = checkEnv(readFileSync(envPath, "utf8"), readFileSync(templatePath, "utf8"));
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`SV-ENV-001 ${problem}\n`);
    process.exit(1);
  }
  process.stdout.write(`env file ok: ${String(templateKeys(readFileSync(templatePath, "utf8")).length)} keys present\n`);
}
