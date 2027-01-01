import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { canonical, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Pin } from "../../eval/src/index.ts";

export class ReleaseError extends Error {
  readonly exit: number;
  constructor(reason: string, exit = 3) {
    super(reason);
    this.exit = exit;
  }
}
export function requireRelease(value: unknown, reason: string, exit = 3): asserts value {
  if (!value) throw new ReleaseError(reason, exit);
}
export const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const kbKey = (value: unknown): value is string =>
  typeof value === "string" && /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,79}$/u.test(value);
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const exact = (value: unknown, keys: string) =>
  object(value) && Object.keys(value).sort().join(" ") === keys.split(" ").sort().join(" ");
export const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);
export const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

export async function regular(path: string) {
  requireRelease((await lstat(path)).isFile(), "not_regular_file");
  return readFile(path);
}
export async function pinned(pin: Pin, base: string) {
  requireRelease(typeof pin?.path === "string" && hash(pin.sha256), "invalid_pin", 2);
  const bytes = await regular(resolve(base, pin.path));
  requireRelease(sha256(bytes) === pin.sha256, "pin_changed");
  return bytes;
}
export const readJson = async <T>(path: string): Promise<T> => JSON.parse(utf8(await regular(path)));
export const readPin = async <T>(pin: Pin, base: string): Promise<T> => JSON.parse(utf8(await pinned(pin, base)));
export const notFound = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
export async function exists(path: string) {
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (notFound(error)) return false;
      throw error;
    },
  );
}
// Resolve existing ancestors before comparing paths that are about to be created.
export async function physicalPath(input: string) {
  let ancestor = resolve(input);
  const missing: string[] = [];
  for (;;) {
    try {
      const physical = await realpath(ancestor);
      const normalized =
        process.platform === "win32"
          ? physical.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\(?=[A-Z]:\\)/iu, "")
          : physical;
      return resolve(normalized, ...missing);
    } catch (error) {
      const parent = dirname(ancestor);
      if (!notFound(error) || parent === ancestor || (await exists(ancestor))) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}
export function containsPath(parent: string, target: string) {
  const part = relative(parent, target);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}
export async function privateOutput(mountRoot: string, output: string, reason: string) {
  const [mount, target] = await Promise.all([physicalPath(mountRoot), physicalPath(output)]);
  requireRelease(!containsPath(mount, target), reason, 2);
  return target;
}
export function validUntil(expiresAt: string) {
  if (typeof expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(expiresAt))
    return false;
  const expiry = Date.parse(expiresAt);
  const normalized = expiresAt.length === 20 ? expiresAt.slice(0, -1) + ".000Z" : expiresAt;
  return expiry > Date.now() && new Date(expiry).toISOString() === normalized;
}
export async function durable(path: string, bytes: Buffer | string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}
export async function atomicJson(path: string, value: unknown, beforeReplace?: () => void) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  try {
    await durable(temp, canonical(value));
    beforeReplace?.();
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
