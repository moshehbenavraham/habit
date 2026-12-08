import { InputError } from "./data.ts";

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function jsonObject(request: Request, maxLength = 32_768) {
  const body = await request.text();
  if (body.length > maxLength) throw new InputError("The request is too large.");
  try {
    const value = record(JSON.parse(body));
    if (value) return value;
  } catch {
    // Invalid JSON receives the same response as any other invalid request body.
  }
  throw new InputError("Expected a JSON object.");
}
