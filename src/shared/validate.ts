// Boundary validation + a typed HTTP error. Kept dependency-free — a handful of
// fields don't justify a schema library. Reach for zod if the API surface grows.

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function need(body: any, key: string): unknown {
  if (body?.[key] === undefined || body?.[key] === null) throw new HttpError(400, `missing field: ${key}`);
  return body[key];
}

export function str(body: any, key: string): string {
  const v = need(body, key);
  if (typeof v !== "string" || v === "") throw new HttpError(400, `${key} must be a non-empty string`);
  return v;
}

export function num(body: any, key: string): number {
  const v = need(body, key);
  if (typeof v !== "number" || !Number.isFinite(v)) throw new HttpError(400, `${key} must be a number`);
  return v;
}

export function bool(body: any, key: string, dflt = false): boolean {
  const v = body?.[key];
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") throw new HttpError(400, `${key} must be a boolean`);
  return v;
}

// Map any thrown value to an HTTP status (HttpError carries its own; else 500).
export function statusOf(e: unknown, fallback = 500): number {
  return e instanceof HttpError ? e.status : fallback;
}
