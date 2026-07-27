// Typed HTTP error + status mapper. Field validation now lives in zod schemas
// (see schemas.ts); this is only for domain errors like "not found".

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

// Map any thrown value to an HTTP status (HttpError carries its own; else 500).
export function statusOf(e: unknown, fallback = 500): number {
  return e instanceof HttpError ? e.status : fallback;
}
