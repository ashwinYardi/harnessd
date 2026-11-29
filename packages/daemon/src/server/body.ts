// One shared request-body validator for the issue write routes (MET-307). Each route gives
// the field spec; a failure is 400 invalid_body with one message per field, as docs/API.md
// defines. The pause, setup and secret parsers keep their own checks.
import { HttpError } from "./router.ts";

export interface StringField {
  type: "string";
  /** A missing value is an error. */
  required?: boolean;
  /** Allow an explicit null, for an optional field such as move's `after`. */
  nullable?: boolean;
  /** Reject an empty or whitespace-only string. */
  nonEmpty?: boolean;
  /** Inclusive character bounds. */
  min?: number;
  max?: number;
}

export interface IntegerField {
  type: "integer";
  required?: boolean;
  /** Inclusive bounds. */
  min?: number;
  max?: number;
}

export type FieldSpec = StringField | IntegerField;
export type BodySpec = Record<string, FieldSpec>;

const MAX_LENGTH = 65_535;

function lengthText(field: StringField): string {
  const { min, max } = field;
  if (min !== undefined && max !== undefined) return `Must be ${min} to ${max} characters.`;
  if (min !== undefined && min > 1) return `Must be at least ${min} characters.`;
  if (max !== undefined) return `Must be at most ${max} characters.`;
  return "Invalid length.";
}

function rangeText(field: IntegerField): string {
  const { min, max } = field;
  if (min !== undefined && max !== undefined) return `Must be ${min} to ${max}.`;
  if (min !== undefined) return `Must be at least ${min}.`;
  if (max !== undefined) return `Must be at most ${max}.`;
  return "Invalid value.";
}

/**
 * Checks `body` against `spec` and returns the known fields. Unknown keys are rejected,
 * so a typo cannot be ignored. Every failure is one 400 `invalid_body` with a `fields` map.
 */
export function parseBody(body: unknown, spec: BodySpec): Record<string, unknown> {
  const fields: Record<string, string> = {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", {
      body: "Must be a JSON object.",
    });
  }
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!(key in spec)) fields[key] = "Unknown field.";
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(spec)) {
    const value = input[key];
    if (value === undefined) {
      if (field.required) fields[key] = "Required.";
      continue;
    }
    if (value === null) {
      if (field.type === "string" && field.nullable) {
        out[key] = null;
      } else {
        fields[key] = field.type === "string" ? "Must be a string." : "Must be an integer.";
      }
      continue;
    }
    if (field.type === "string") {
      if (typeof value !== "string") {
        fields[key] = "Must be a string.";
        continue;
      }
      if ((field.required || field.nonEmpty) && value.trim() === "") {
        fields[key] = "Must not be empty.";
        continue;
      }
      if (value.length > MAX_LENGTH || (field.max !== undefined && value.length > field.max)) {
        fields[key] = lengthText(field);
        continue;
      }
      if (field.min !== undefined && value.length < field.min) {
        fields[key] = lengthText(field);
        continue;
      }
      out[key] = value;
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
      fields[key] = "Must be an integer.";
      continue;
    }
    if (
      (field.min !== undefined && value < field.min) ||
      (field.max !== undefined && value > field.max)
    ) {
      fields[key] = rangeText(field);
      continue;
    }
    out[key] = value;
  }
  if (Object.keys(fields).length > 0) {
    throw new HttpError(400, "invalid_body", "the request body is invalid", fields);
  }
  return out;
}
