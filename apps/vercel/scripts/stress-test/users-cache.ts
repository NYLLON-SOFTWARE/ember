import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Session } from "./client.ts";
import { createSolidPng, type FakeUserSpec } from "./fixtures.ts";

export interface CachedUserEntry {
  readonly spec: Omit<FakeUserSpec, "avatar">;
  readonly session: Session;
}

export interface UsersCacheFile {
  readonly version: 1;
  readonly origin: string;
  readonly tag: string;
  readonly joinCode: string;
  readonly admin: Session;
  readonly users: readonly CachedUserEntry[];
  readonly updatedAt: string;
}

export function hydrateFakeUserSpec(entry: CachedUserEntry["spec"]): FakeUserSpec {
  const i = Math.max(0, entry.index - 1);
  const num = String(entry.index).padStart(3, "0");
  const r = (53 + i * 37) % 210;
  const g = (89 + i * 61) % 210;
  const b = (127 + i * 83) % 210;
  return {
    ...entry,
    avatar: {
      name: `avatar-${num}.png`,
      type: "image/png",
      bytes: createSolidPng(64, 64, r, g, b),
    },
  };
}

export function loadUsersCache(filePath: string, expectedOrigin: string): UsersCacheFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<UsersCacheFile>;
    if (
      parsed.version !== 1 ||
      parsed.origin !== expectedOrigin ||
      typeof parsed.joinCode !== "string" ||
      !parsed.admin ||
      typeof parsed.admin.cookie !== "string" ||
      !Array.isArray(parsed.users)
    ) {
      return null;
    }
    return parsed as UsersCacheFile;
  } catch {
    return null;
  }
}

export function saveUsersCache(filePath: string, cache: UsersCacheFile): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, JSON.stringify(cache, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that don't support POSIX modes
  }
}
