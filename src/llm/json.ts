// JSON Schema helpers and lenient JSON extraction shared by all three LLM links.
import { z } from "zod";

export class MalformedOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedOutputError";
  }
}

type Json = Record<string, any>;

/** zod -> draft-7 JSON Schema, without the `$schema` marker (providers do not want it). */
export function toJsonSchema(schema: z.ZodType): Json {
  const js = z.toJSONSchema(schema, { target: "draft-7" }) as Json;
  delete js.$schema;
  return js;
}

// Keywords that strict structured-output validators commonly reject. zod re-checks them after parsing anyway.
const STRICT_DROP = new Set([
  "default",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "patternProperties",
]);

function makeNullable(node: Json): Json {
  if (Array.isArray(node.type)) return node.type.includes("null") ? node : { ...node, type: [...node.type, "null"] };
  if (typeof node.type === "string") return { ...node, type: [node.type, "null"] };
  if (Array.isArray(node.enum)) return node.enum.includes(null) ? node : { ...node, enum: [...node.enum, null] };
  if (Array.isArray(node.anyOf)) return node.anyOf.some((n: Json) => n?.type === "null") ? node : { ...node, anyOf: [...node.anyOf, { type: "null" }] };
  return { anyOf: [node, { type: "null" }] };
}

function strictNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictNode);
  if (!node || typeof node !== "object") return node;
  const src = node as Json;
  const out: Json = {};
  for (const [k, v] of Object.entries(src)) {
    if (STRICT_DROP.has(k) && typeof v !== "object") continue;
    if (k === "properties" || k === "$defs" || k === "definitions") {
      out[k] = Object.fromEntries(Object.entries(v as Json).map(([pk, pv]) => [pk, strictNode(pv)]));
    } else if (k === "enum" || k === "const" || k === "required") {
      out[k] = v;
    } else {
      out[k] = strictNode(v);
    }
  }
  if (out.properties && typeof out.properties === "object") {
    const originallyRequired = new Set<string>(Array.isArray(src.required) ? src.required : []);
    const props: Json = out.properties;
    for (const key of Object.keys(props)) if (!originallyRequired.has(key)) props[key] = makeNullable(props[key]);
    out.required = Object.keys(props);
    out.additionalProperties = false;
  } else if (out.type === "object" && !out.properties) {
    out.properties = {};
    out.required = [];
    out.additionalProperties = false;
  }
  return out;
}

/**
 * Strict variant of a JSON Schema: every property is required, no extra properties, and formerly optional properties
 * accept null (so a strict model can still say "absent"). Validation keywords strict validators reject are removed;
 * the caller's zod schema still enforces them after parsing.
 */
export function strictSchema(js: Json): Json {
  return strictNode(js) as Json;
}

export interface PreparedSchema {
  /** Strict schema whose root is always an object. */
  json: Json;
  /** True when the caller's schema was not an object and was wrapped as `{ value: ... }`. */
  wrapped: boolean;
}

export function prepareSchema(schema: z.ZodType, strict = true): PreparedSchema {
  const js = toJsonSchema(schema);
  const fix = (x: Json) => (strict ? strictSchema(x) : x);
  if (js.type === "object") return { json: fix(js), wrapped: false };
  const inner = fix(js);
  return { json: { type: "object", properties: { value: inner }, required: ["value"], additionalProperties: false }, wrapped: true };
}

/** Remove nulls from object properties (strict mode turns optional keys into nullable ones). */
export function stripNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripNulls);
  if (v && typeof v === "object") {
    const out: Json = {};
    for (const [k, x] of Object.entries(v)) if (x !== null) out[k] = stripNulls(x);
    return out;
  }
  return v;
}

/** Find the first balanced JSON object or array in free text, ignoring braces inside strings. */
function firstBalanced(text: string): string | null {
  for (let start = 0; start < text.length; start++) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const stack: string[] = [];
    let inStr = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") stack.push("}");
      else if (c === "[") stack.push("]");
      else if (c === "}" || c === "]") {
        if (stack.pop() !== c) break;
        if (!stack.length) {
          const cand = text.slice(start, i + 1);
          try {
            JSON.parse(cand);
            return cand;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

/** Parse model text as JSON: plain, fenced, or buried in prose. Returns undefined when nothing parses. */
export function extractJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const fence = t.match(/```(?:json|JSON)?\s*\n?([\s\S]*?)```/);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* fall through */
    }
  }
  const found = firstBalanced(t);
  return found ? JSON.parse(found) : undefined;
}

/** Validate against the caller's schema. Retries once with nulls removed (strict-mode output). */
export function validateAgainst<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const first = schema.safeParse(value);
  if (first.success) return first.data;
  const second = schema.safeParse(stripNulls(value));
  if (second.success) return second.data;
  const issues = first.error.issues
    .slice(0, 4)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  throw new MalformedOutputError(`answer did not match the schema (${issues})`);
}

/** Text -> validated object, honouring the root wrapper added by prepareSchema. */
export function parseObjectText<S extends z.ZodType>(schema: S, prep: PreparedSchema, text: string): z.infer<S> {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (e) {
    throw new MalformedOutputError(`answer was not valid JSON (${(e as Error).message})`);
  }
  if (raw === undefined) throw new MalformedOutputError("no JSON found in the answer");
  return validateStructured(schema, prep, raw);
}

/** Already-parsed value -> validated object, honouring the root wrapper. */
export function validateStructured<S extends z.ZodType>(schema: S, prep: PreparedSchema, raw: unknown): z.infer<S> {
  let v = raw;
  if (prep.wrapped) v = raw && typeof raw === "object" && !Array.isArray(raw) && "value" in (raw as Json) ? (raw as Json).value : raw;
  return validateAgainst(schema, v);
}

export const JSON_REMINDER =
  "Your previous answer could not be used. Reply again with one valid JSON value that matches the requested schema exactly. Output only the JSON, with no commentary and no code fences.";
