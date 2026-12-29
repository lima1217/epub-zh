export class EdgeHttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "EdgeHttpError";
    this.status = status;
    this.code = code;
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof EdgeHttpError) {
    return jsonResponse({ error: err.message, code: err.code }, err.status);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: msg, code: "unexpected" }, 500);
}
