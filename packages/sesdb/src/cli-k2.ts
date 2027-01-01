import type { BatchSubquery } from "./sql-client.js";

/**
 * Parse a SQL `--param` token, supporting both positional JSON literals (`"claude"`, `42`)
 * and `name=<json>` pairs (`provider="claude"`).
 */
export function parseSqlParamToken(raw: string): { name?: string; value: string | number | boolean | null } {
  const eq = raw.indexOf("=");
  if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.slice(0, eq))) {
    const name = raw.slice(0, eq);
    const val = JSON.parse(raw.slice(eq + 1)) as string | number | boolean | null;
    return { name, value: val };
  }
  return { value: JSON.parse(raw) as string | number | boolean | null };
}

/**
 * Normalize batch JSON input (accepts either a JSON array of subqueries or `{ queries: [...] }`).
 */
export function parseBatchPayload(rawJson: string): BatchSubquery[] {
  const parsed = JSON.parse(rawJson) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { queries?: unknown }).queries)
      ? (parsed as { queries: unknown[] }).queries
      : undefined;
  if (!list || list.length === 0) {
    throw new Error("batch payload must be a non-empty JSON array or { queries: [...] }");
  }
  if (list.length > 32) {
    throw new Error(`batch accepts at most 32 subqueries, got ${list.length}`);
  }
  return list.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`batch item ${idx} must be an object`);
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" && rec.name
      ? rec.name
      : typeof rec.id === "string" && rec.id
        ? rec.id
        : `q${idx + 1}`;
    return { ...rec, name } as BatchSubquery;
  });
}
