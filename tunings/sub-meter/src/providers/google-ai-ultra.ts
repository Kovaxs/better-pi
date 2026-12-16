import { clampPercent } from "../format.ts";
import {
	ProviderError,
	type ModelUsageShare,
	type ProviderContext,
	type UsageAdapter,
	type UsageSnapshot,
} from "../types.ts";

export const GOOGLE_AI_ULTRA_USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";

const MAX_MODEL_SHARES = 64;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function roundPercent(value: number): number {
	// Avoid IEEE 754 drift such as `100 - 94.9 === 5.099999999999994`.
	const rounded = Math.round(clampPercent(value) * 1_000_000) / 1_000_000;
	return rounded === 0 ? 0 : rounded;
}

function parseResetTime(value: unknown): number | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseModelUsages(value: unknown): ModelUsageShare[] {
	if (!Array.isArray(value)) return [];
	const shares: ModelUsageShare[] = [];
	for (const rawItem of value) {
		if (shares.length >= MAX_MODEL_SHARES) break;
		const item = record(rawItem);
		if (!item || typeof item.modelId !== "string") continue;
		const modelId = item.modelId.trim();
		if (!modelId) continue;
		// Proto3 JSON omits 0.0 scalar fields; explicit non-numeric values are skipped.
		const used = item.usedPercentage === undefined ? 0 : finite(item.usedPercentage);
		if (used === undefined) continue;
		shares.push({ modelId, percentUsed: roundPercent(used) });
	}
	shares.sort((a, b) => (b.percentUsed - a.percentUsed) || a.modelId.localeCompare(b.modelId));
	return shares;
}

export function parseGoogleAiUltraUsage(value: unknown, now = Date.now()): UsageSnapshot | undefined {
	const input = record(value);
	if (!input) return undefined;
	const resetsAt = parseResetTime(input.resetTime);
	const parsedShares = parseModelUsages(input.modelUsages);
	let remaining: number | undefined;
	if (input.remainingPercentage !== undefined) {
		const rawRemaining = finite(input.remainingPercentage);
		if (rawRemaining === undefined) return undefined;
		remaining = clampPercent(rawRemaining);
	} else if (resetsAt !== undefined || parsedShares.length > 0) {
		// Proto3 omits `remainingPercentage: 0` when the monthly allowance is exhausted.
		remaining = 0;
	} else {
		return undefined;
	}
	const percentUsed = roundPercent(100 - remaining);
	const modelUsages = percentUsed > 0 && parsedShares.length > 0 ? parsedShares : undefined;
	return {
		provider: "google-ai-ultra",
		windows: [{ kind: "month", percentUsed, ...(resetsAt === undefined ? {} : { resetsAt }) }],
		measuredAt: now,
		...(percentUsed >= 100 ? { limited: true } : {}),
		...(modelUsages ? { modelUsages } : {}),
	};
}

function extractBearerHeader(headers: Record<string, string | null> | undefined): string | undefined {
	if (!headers) return undefined;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== "authorization" || typeof value !== "string") continue;
		const trimmed = value.trim();
		if (/^bearer\s+\S+/i.test(trimmed)) return trimmed;
	}
	return undefined;
}

// Pi's google-ai-ultra OAuth `toAuth` returns `{ headers: { Authorization: "Bearer ..." } }`
// without setting `apiKey`, so we read `getProviderAuth` first and fall back to `getApiKeyForProvider`.
export async function googleBearerAuthorization(ctx: ProviderContext): Promise<string | undefined> {
	if (ctx.modelRegistry.getProviderAuth) {
		const resolved = await ctx.modelRegistry.getProviderAuth("google-ai-ultra");
		const header = extractBearerHeader(resolved?.auth.headers);
		if (header) return header;
		const apiKey = resolved?.auth.apiKey?.trim();
		if (apiKey) return `Bearer ${apiKey}`;
		return undefined;
	}
	const token = (await ctx.modelRegistry.getApiKeyForProvider("google-ai-ultra"))?.trim();
	return token ? `Bearer ${token}` : undefined;
}

export const googleAiUltraAdapter: UsageAdapter = {
	provider: "google-ai-ultra",
	authLabel(ctx) {
		return ctx.model && ctx.modelRegistry.isUsingOAuth(ctx.model) ? "Google OAuth" : "API key";
	},
	async supports(ctx) {
		return ctx.model?.provider === "google-ai-ultra" && ctx.modelRegistry.isUsingOAuth(ctx.model);
	},
	async fetch(ctx, signal) {
		let authorization: string | undefined;
		try {
			authorization = await googleBearerAuthorization(ctx);
		} catch (error) {
			throw new ProviderError(
				"Google AI Ultra OAuth credentials are unavailable; run /login to sign in again",
				"auth",
				undefined,
				error,
			);
		}
		if (!authorization) {
			throw new ProviderError("Google AI Ultra OAuth credentials are unavailable; run /login to sign in again", "auth");
		}
		let response: Response;
		try {
			response = await fetch(GOOGLE_AI_ULTRA_USAGE_URL, {
				headers: { Authorization: authorization, Accept: "application/json" },
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
			});
		} catch (error) {
			throw new ProviderError("Google AI Ultra usage request failed", "network", undefined, error);
		}
		if (response.status === 401) {
			throw new ProviderError("Google AI Ultra sign-in was rejected; run /login to sign in again", "auth", 401);
		}
		if (response.status === 402) {
			throw new ProviderError("Your Google account does not have an eligible Google AI Ultra plan", "entitlement", 402);
		}
		if (response.status === 403) {
			const body = await response.text().catch(() => "");
			if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes/i.test(body)) {
				throw new ProviderError(
					"Google AI Ultra sign-in is missing quota permissions; run /login to sign in again",
					"auth",
					403,
				);
			}
			if (/SERVICE_DISABLED|oauth client is not authorized/i.test(body)) {
				throw new ProviderError("Google AI Ultra usage is currently unavailable in Pi", "entitlement", 403);
			}
			if (/QuotaFailure|upgrade your tier|active Google AI Ultra|not eligible/i.test(body)) {
				throw new ProviderError("Your Google account does not have an eligible Google AI Ultra plan", "entitlement", 403);
			}
		}
		if (!response.ok) {
			throw new ProviderError(`Google AI Ultra usage returned HTTP ${response.status}`, "http", response.status);
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw new ProviderError("Google AI Ultra usage returned invalid JSON", "invalid", undefined, error);
		}
		const snapshot = parseGoogleAiUltraUsage(body);
		if (!snapshot) throw new ProviderError("Google AI Ultra usage response had no valid windows", "invalid");
		return snapshot;
	},
};
