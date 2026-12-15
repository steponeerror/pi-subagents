/**
 * Request identity helpers shared by the external follow-up paths (external-job
 * runner and the ZCode adapter). A follow-up submitted twice with the same
 * request must map to the same run id, so the digest is taken over a stable
 * JSON rendering and the id is derived from the digest alone.
 */

/** Stable JSON (sorted keys) so the same follow-up request always digests the same. */
export function followUpRequestStableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(followUpRequestStableJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${followUpRequestStableJson(record[key])}`).join(",")}}`;
}

/** The follow-up run id derived from a request digest (UUID-shaped). */
export function followUpRequestRunId(requestDigest: string): string {
	const hex = requestDigest.padEnd(32, "0").slice(0, 32).split("");
	hex[12] = "4";
	hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
	const value = hex.join("");
	return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}
