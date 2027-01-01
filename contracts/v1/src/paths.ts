import { closeSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fail } from "./wire.ts";

const portableName = /^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function checkRelative(path: string, pointer: string): void {
  const parts = path.split("/");
  if (
    path.length > 180 ||
    parts.length > 12 ||
    parts.some((part) => !portableName.test(part) || part.endsWith(".") || reserved.test(part))
  ) {
    fail("PATH_UNSAFE", pointer);
  }
}

export function checkedPath(path: string, kind: "file" | "directory", mayBeMissing = false): string {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  const parts = absolute.slice(root.length).split(sep).filter(Boolean);
  let candidate = root;
  for (const [index, part] of parts.entries()) {
    candidate = join(candidate, part);
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (!entry) {
      if (mayBeMissing) return absolute;
      fail("PATH_MISSING");
    }
    if (entry.isSymbolicLink()) fail("PATH_LINK");
    const file = kind === "file" && index === parts.length - 1;
    if (file ? !entry.isFile() : !entry.isDirectory()) fail("PATH_TYPE");
  }
  if (!parts.length && kind === "file") fail("PATH_TYPE");
  return absolute;
}

export function artifactPath(base: string, path: string): string {
  if (!isAbsolute(path)) checkRelative(path, "/artifactRoot");
  return resolve(base, path);
}

export function atOrBelow(base: string, path: string): boolean {
  const tail = relative(base, path);
  return tail !== ".." && !tail.startsWith(".." + sep) && !isAbsolute(tail);
}

export function freshDirectory(path: string): string {
  const directory = checkedPath(path, "directory", true);
  if (lstatSync(directory, { throwIfNoEntry: false })) fail("OUTPUT_EXISTS");
  const { dir } = parse(directory);
  mkdirSync(dir, { recursive: true });
  mkdirSync(directory);
  return directory;
}

export function readBounded(path: string, limit: number, code: string): Buffer {
  const fd = openSync(checkedPath(path, "file"), "r");
  try {
    const data = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null);
      if (!count) return data.subarray(0, length);
      length += count;
    }
    fail(code);
  } finally {
    closeSync(fd);
  }
}
