import type { Json } from "../../../contracts/v1/src/index.ts";
import type { OutputSchema } from "./types.ts";

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

export function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function digest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

export function isSchema(value: unknown, depth = 0): value is OutputSchema {
  if (!object(value) || depth >= 16) return false;
  switch (value.type) {
    case "object":
      return (
        Object.keys(value).length === 4 &&
        value.additionalProperties === false &&
        object(value.properties) &&
        Array.isArray(value.required) &&
        new Set(value.required).size === value.required.length &&
        value.required.every((key) => text(key) && Object.hasOwn(value.properties as object, key)) &&
        Object.entries(value.properties).every(([key, schema]) => text(key) && isSchema(schema, depth + 1))
      );
    case "array":
      return Object.keys(value).length === 2 && isSchema(value.items, depth + 1);
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "null":
      return Object.keys(value).length === 1;
    default:
      return false;
  }
}

export function conforms(value: unknown, schema: OutputSchema): value is Json {
  switch (schema.type) {
    case "object":
      return (
        object(value) &&
        schema.required.every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(
          ([key, entry]) => Object.hasOwn(schema.properties, key) && conforms(entry, schema.properties[key]),
        )
      );
    case "array":
      return Array.isArray(value) && value.every((item) => conforms(item, schema.items));
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string" && value.isWellFormed();
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
  }
}
