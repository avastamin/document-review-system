// Node-only helpers: reading the fixture files from disk.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fieldDefinitionsSchema, manifestSchema, type FieldDefinitions, type Manifest } from "./index.js";

// Field definitions are data (fixtures/expected-fields.json), not code. By
// default we resolve the repo's fixtures folder relative to this file
// (packages/shared/dist -> repo root), which holds both locally and in the
// Docker image because the image keeps the repo layout. FIXTURES_DIR overrides it.
export function fixturesDir(): string {
  const fromEnv = process.env.FIXTURES_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../fixtures");
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}

export async function loadFieldDefinitions(dir = fixturesDir()): Promise<FieldDefinitions> {
  return fieldDefinitionsSchema.parse(await readJson(path.join(dir, "expected-fields.json")));
}

export async function loadManifest(dir = fixturesDir()): Promise<Manifest> {
  return manifestSchema.parse(await readJson(path.join(dir, "documents.json")));
}

/** ioredis-style connection options from a redis:// URL (used by BullMQ). */
export function redisOptionsFromUrl(redisUrl: string): { host: string; port: number; password?: string; db?: number } {
  const url = new URL(redisUrl);
  const db = url.pathname.length > 1 ? Number(url.pathname.slice(1)) : undefined;
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(db !== undefined ? { db } : {}),
  };
}
