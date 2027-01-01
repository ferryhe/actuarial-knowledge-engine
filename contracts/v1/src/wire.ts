import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Scope } from "./types.ts";

export class ContractError extends Error {
  readonly code: string;
  readonly pointer: string;
  readonly file?: string;
  readonly row?: number;

  constructor(code: string, pointer = "", file?: string, row?: number) {
    super(code);
    this.code = code;
    this.pointer = pointer;
    this.file = file;
    this.row = row;
  }
}

export function fail(code: string, pointer = "", file?: string, row?: number): never {
  throw new ContractError(code, pointer, file, row);
}

export const maxMetadata = 256 * 1024;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

function json(value: unknown): string {
  if (typeof value === "string" && value.isWellFormed()) return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + Array.from(value, json).join(",") + "]";
  if (isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => json(key) + ":" + json(value[key]))
        .join(",") +
      "}"
    );
  }
  fail("JSON_VALUE");
}

export function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function canonical(value: unknown): string {
  return json(value) + "\n";
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function contentDigest(value: unknown): string {
  return sha256(canonical(value));
}

export function recordId(kbId: string, nativeKey: string, revision: string): string {
  return contentDigest([kbId, nativeKey, revision]);
}

export function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function normalizedScope(scope: Scope): Scope {
  return {
    ...scope,
    visibility: [...scope.visibility].sort(),
    tools: [...scope.tools].sort(),
    outbound: scope.outbound
      .map(({ provider, access }) => ({ provider, access: [...access].sort() }))
      .sort((left, right) => compare(left.provider, right.provider)),
  };
}

export function scopeDigest(scope: Scope): string {
  return contentDigest(normalizedScope(scope));
}

export function day(value: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.slice(0, 4) === "0000") return false;
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function latestDay(value: string): string | undefined {
  if (value.length === 4) return day(value + "-12-31") ? value + "-12-31" : undefined;
  if (value.length === 7) {
    if (!day(value + "-01")) return;
    for (const last of ["31", "30", "29", "28"]) {
      if (day(value + "-" + last)) return value + "-" + last;
    }
  }
  return day(value) ? value : undefined;
}

type Schema = {
  $ref?: string;
  const?: unknown;
  enum?: unknown[];
  oneOf?: Schema[];
  type?: "string" | "number" | "integer" | "object" | "array";
  format?: "date";
  pattern?: string;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  required?: string[];
  properties?: { [key: string]: Schema };
  propertyNames?: Schema;
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
};

const bundle = JSON.parse(readFileSync(new URL("../fixtures/schema/contracts-v1.json", import.meta.url), "utf8")) as {
  $defs: { [key: string]: Schema };
};

export const schemaDigest = contentDigest(bundle);

function child(parent: string, key: string | number): string {
  return parent + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1");
}

function invalidAt(schema: Schema, value: unknown, at: string): string | undefined {
  if (schema.$ref) return invalidAt(bundle.$defs[schema.$ref.slice("#/$defs/".length)], value, at);
  if (schema.oneOf) {
    const options = schema.oneOf.map((option) => invalidAt(option, value, at));
    const matches = options.filter((issue) => issue === undefined).length;
    if (matches === 1) return;
    if (matches > 1) return at;
    const discriminated =
      isObject(value) &&
      schema.oneOf.find((option) => {
        const tags = Object.entries(option.properties ?? {}).filter(([, property]) => property.const !== undefined);
        return tags.length > 0 && tags.every(([key, property]) => property.const === value[key]);
      });
    return discriminated ? invalidAt(discriminated, value, at) : at;
  }
  if (schema.const !== undefined && schema.const !== value) return at;
  if (schema.enum && !schema.enum.includes(value)) return at;

  switch (schema.type) {
    case "string":
      if (
        typeof value !== "string" ||
        !value.isWellFormed() ||
        value.length < (schema.minLength ?? 0) ||
        (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) ||
        (schema.format === "date" && !day(value))
      )
        return at;
      break;
    case "number":
    case "integer":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (schema.type === "integer" && !Number.isSafeInteger(value)) ||
        value < (schema.minimum ?? -Infinity) ||
        value > (schema.maximum ?? Infinity)
      )
        return at;
      break;
    case "object":
      if (!isObject(value)) return at;
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) return child(at, key);
      }
      for (const key of Object.keys(value)) {
        const pointer = child(at, key);
        if (schema.propertyNames && invalidAt(schema.propertyNames, key, pointer) !== undefined) return pointer;
        const property =
          schema.properties && Object.hasOwn(schema.properties, key)
            ? schema.properties[key]
            : schema.additionalProperties;
        if (property === false) return pointer;
        if (typeof property === "object") {
          const issue = invalidAt(property, value[key], pointer);
          if (issue !== undefined) return issue;
        }
      }
      break;
    case "array":
      if (
        !Array.isArray(value) ||
        value.length < (schema.minItems ?? 0) ||
        value.length > (schema.maxItems ?? Infinity)
      )
        return at;
      for (const [index, item] of value.entries()) {
        const issue = invalidAt(schema.items!, item, child(at, index));
        if (issue !== undefined) return issue;
      }
      if (schema.uniqueItems && new Set(value.map(canonical)).size !== value.length) return at;
      break;
  }
}

export function checkSchema(name: string, value: unknown, code: string, file?: string, row?: number): void {
  const pointer = invalidAt(bundle.$defs[name], value, "");
  if (pointer !== undefined) fail(code, pointer, file, row);
}

export function parseJson(bytes: Uint8Array, code: string, file?: string, row?: number): unknown {
  try {
    return JSON.parse(decode(bytes));
  } catch {
    fail(code, "", file, row);
  }
}
