#!/usr/bin/env node
/**
 * Validate an OpenKatsura Plugin Protocol 1.1 manifest.json file or plugin directory.
 *
 * Usage:
 *   node scripts/validate-plugin-manifest.mjs <manifest.json | plugin-dir> [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const targetArg = args.find((arg) => !arg.startsWith("-"));

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.resolve(scriptDir, "../packages/plugin-protocol/dist/index.js");
const srcEntry = path.resolve(scriptDir, "../packages/plugin-protocol/src/index.ts");
let validatePluginManifest11;
try {
  const protocolModule = await import(
    pathToFileURL(fs.existsSync(distEntry) ? distEntry : srcEntry).href
  );
  if (typeof protocolModule?.validatePluginManifest11 !== "function") {
    throw new Error("Loaded plugin-protocol module does not export validatePluginManifest11");
  }
  validatePluginManifest11 = protocolModule.validatePluginManifest11;
} catch (err) {
  const issue = {
    path: "",
    code: "VALIDATOR_LOAD_FAILED",
    message: `Failed to load plugin-protocol validator: ${err instanceof Error ? err.message : String(err)}`,
    severity: "error",
  };
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, errors: [issue], warnings: [] }, null, 2));
  } else {
    console.error(`ERROR [VALIDATOR_LOAD_FAILED]: ${issue.message}`);
  }
  process.exit(1);
}

if (!targetArg) {
  const msg = "Usage: node scripts/validate-plugin-manifest.mjs <manifest.json | plugin-dir> [--json]";
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, errors: [{ path: "", code: "MISSING_ARGUMENT", message: msg, severity: "error" }], warnings: [] }, null, 2));
  } else {
    console.error(msg);
  }
  process.exit(1);
}

const resolvedTarget = path.resolve(targetArg);
let manifestPath = resolvedTarget;
try {
  if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
    manifestPath = path.join(resolvedTarget, "manifest.json");
  }
} catch {
  // Handled below
}

if (!fs.existsSync(manifestPath)) {
  const err = { path: "", code: "MANIFEST_NOT_FOUND", message: `Manifest file not found: ${manifestPath}`, severity: "error" };
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, manifestPath, errors: [err], warnings: [] }, null, 2));
  } else {
    console.error(`ERROR [MANIFEST_NOT_FOUND]: ${err.message}`);
  }
  process.exit(1);
}

let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
} catch (err) {
  const issue = { path: "", code: "INVALID_JSON", message: `Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`, severity: "error" };
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, manifestPath, errors: [issue], warnings: [] }, null, 2));
  } else {
    console.error(`ERROR [INVALID_JSON]: ${issue.message}`);
  }
  process.exit(1);
}

const result = validatePluginManifest11(parsed);

if (jsonMode) {
  console.log(JSON.stringify({
    ok: result.ok,
    manifestPath,
    ...(result.ok ? { id: result.manifest.id, version: result.manifest.version, capabilities: result.manifest.capabilities } : {}),
    errors: result.errors,
    warnings: result.warnings,
  }, null, 2));
} else if (result.ok) {
  console.log(`OK: ${result.manifest.id}@${result.manifest.version} (Plugin Protocol ${result.manifest.manifestVersion}, ${result.manifest.capabilities.length} capability(ies))`);
  for (const w of result.warnings) {
    console.warn(`WARN [${w.code}] ${w.path || "/"}: ${w.message}`);
  }
} else {
  console.error(`INVALID: ${manifestPath}`);
  for (const e of result.errors) {
    console.error(`  ERROR [${e.code}] ${e.path || "/"}: ${e.message}`);
  }
  for (const w of result.warnings) {
    console.warn(`  WARN  [${w.code}] ${w.path || "/"}: ${w.message}`);
  }
}

process.exit(result.ok ? 0 : 1);
