import assert from "node:assert/strict";
import test from "node:test";
import {
	GOOGLE_AI_ULTRA_USAGE_URL,
	googleAiUltraAdapter,
	googleBearerAuthorization,
	parseGoogleAiUltraUsage,
} from "../src/providers/google-ai-ultra.ts";
import { adapterFor } from "../src/providers/index.ts";
import type { ProviderContext } from "../src/types.ts";

const now = Date.UTC(2026, 11, 16);
const resetTime = "2027-01-01T08:00:00Z";

function oauthContext(token = "ya29.secret-token", oauth = true): ProviderContext {
	return {
		model: { provider: "google-ai-ultra" },
		modelRegistry: {
			isUsingOAuth: () => oauth,
			getApiKeyForProvider: async () => undefined,
			getProviderAuth: async () => ({ auth: { headers: { Authorization: `Bearer ${token}` } } }),
		},
	};
}

test("adapter registry resolves google-ai-ultra", () => {
	assert.equal(adapterFor("google-ai-ultra"), googleAiUltraAdapter);
	assert.equal(googleAiUltraAdapter.authLabel?.(oauthContext()), "Google OAuth");
	assert.equal(googleAiUltraAdapter.authLabel?.(oauthContext("tok", false)), "API key");
});

test("Google AI Ultra parser maps remainingPercentage, resetTime, and sorted modelUsages", () => {
	const snapshot = parseGoogleAiUltraUsage({
		remainingPercentage: 94.9,
		resetTime,
		modelUsages: [
			{ modelId: "gemini-4-hydrogen", usedPercentage: 30 },
			{ modelId: "gemini-4-neon", usedPercentage: 70 },
			{ modelId: "gemini-4-carbon" },
		],
	}, now);
	assert.deepEqual(snapshot, {
		provider: "google-ai-ultra",
		windows: [{ kind: "month", percentUsed: 5.1, resetsAt: Date.parse(resetTime) }],
		measuredAt: now,
		modelUsages: [
			{ modelId: "gemini-4-neon", percentUsed: 70 },
			{ modelId: "gemini-4-hydrogen", percentUsed: 30 },
			{ modelId: "gemini-4-carbon", percentUsed: 0 },
		],
	});
});

test("Google AI Ultra parser omits stale model shares at 100% remaining and clamps values", () => {
	assert.deepEqual(
		parseGoogleAiUltraUsage({
			remainingPercentage: 100,
			resetTime,
			modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
		}, now),
		{
			provider: "google-ai-ultra",
			windows: [{ kind: "month", percentUsed: 0, resetsAt: Date.parse(resetTime) }],
			measuredAt: now,
		},
	);
	assert.deepEqual(
		parseGoogleAiUltraUsage({ remainingPercentage: 105, resetTime: "invalid" }, now),
		{
			provider: "google-ai-ultra",
			windows: [{ kind: "month", percentUsed: 0 }],
			measuredAt: now,
		},
	);
	assert.deepEqual(
		parseGoogleAiUltraUsage({ remainingPercentage: -5 }, now),
		{
			provider: "google-ai-ultra",
			windows: [{ kind: "month", percentUsed: 100 }],
			measuredAt: now,
			limited: true,
		},
	);
});

test("Google AI Ultra parser handles proto3 omitted zero remaining when other quota fields exist", () => {
	assert.deepEqual(parseGoogleAiUltraUsage({ resetTime }, now), {
		provider: "google-ai-ultra",
		windows: [{ kind: "month", percentUsed: 100, resetsAt: Date.parse(resetTime) }],
		measuredAt: now,
		limited: true,
	});
	assert.deepEqual(
		parseGoogleAiUltraUsage({ modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }] }, now),
		{
			provider: "google-ai-ultra",
			windows: [{ kind: "month", percentUsed: 100 }],
			measuredAt: now,
			limited: true,
			modelUsages: [{ modelId: "gemini-4-neon", percentUsed: 100 }],
		},
	);
});

test("Google AI Ultra parser rejects empty or malformed responses", () => {
	assert.equal(parseGoogleAiUltraUsage(null), undefined);
	assert.equal(parseGoogleAiUltraUsage([]), undefined);
	assert.equal(parseGoogleAiUltraUsage({}), undefined);
	assert.equal(parseGoogleAiUltraUsage({ resetTime: "" }), undefined);
	assert.equal(parseGoogleAiUltraUsage({ resetTime: "not-a-date" }), undefined);
	assert.equal(parseGoogleAiUltraUsage({ modelUsages: [] }), undefined);
	assert.equal(parseGoogleAiUltraUsage({ remainingPercentage: null }), undefined);
	assert.equal(parseGoogleAiUltraUsage({ remainingPercentage: "50" }), undefined);
	assert.equal(parseGoogleAiUltraUsage({ remainingPercentage: Number.NaN }), undefined);
});

test("Google AI Ultra supports requires google-ai-ultra with OAuth", async () => {
	assert.equal(await googleAiUltraAdapter.supports(oauthContext()), true);
	assert.equal(await googleAiUltraAdapter.supports(oauthContext("tok", false)), false);
	assert.equal(await googleAiUltraAdapter.supports({
		model: { provider: "google" },
		modelRegistry: { isUsingOAuth: () => true, getApiKeyForProvider: async () => "api-key" },
	}), false);
});

test("googleBearerAuthorization prefers getProviderAuth headers and falls back to apiKey", async () => {
	assert.equal(await googleBearerAuthorization(oauthContext("ya29.abc")), "Bearer ya29.abc");
	assert.equal(
		await googleBearerAuthorization({
			model: { provider: "google-ai-ultra" },
			modelRegistry: {
				isUsingOAuth: () => true,
				getApiKeyForProvider: async () => undefined,
				getProviderAuth: async () => ({ auth: { headers: { authorization: "Bearer ya29.lower" } } }),
			},
		}),
		"Bearer ya29.lower",
	);
	assert.equal(
		await googleBearerAuthorization({
			model: { provider: "google-ai-ultra" },
			modelRegistry: {
				isUsingOAuth: () => true,
				getApiKeyForProvider: async () => "ya29.fallback",
			},
		}),
		"Bearer ya29.fallback",
	);
});

test("Google AI Ultra adapter fetches fixed endpoint with Bearer token and no DPoP", async (t) => {
	let requestedUrl: string | URL | Request | undefined;
	let redirect: RequestRedirect | undefined;
	let headers: Headers | undefined;
	t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
		requestedUrl = url;
		redirect = init?.redirect;
		headers = new Headers(init?.headers);
		return new Response(JSON.stringify({
			remainingPercentage: 73.5,
			resetTime,
			modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
		}), { status: 200 });
	});
	const snapshot = await googleAiUltraAdapter.fetch(oauthContext("ya29.token"), new AbortController().signal);
	assert.equal(requestedUrl, GOOGLE_AI_ULTRA_USAGE_URL);
	assert.equal(redirect, "error");
	assert.equal(headers?.get("authorization"), "Bearer ya29.token");
	assert.equal(headers?.get("accept"), "application/json");
	assert.equal(headers?.has("dpop"), false);
	assert.equal(snapshot.windows[0].kind, "month");
	assert.equal(snapshot.windows[0].percentUsed, 26.5);
	assert.deepEqual(snapshot.modelUsages, [{ modelId: "gemini-4-neon", percentUsed: 100 }]);
});

test("Google AI Ultra adapter reports auth failure without leaking credentials", async () => {
	const token = "ya29.super-secret";
	await assert.rejects(
		googleAiUltraAdapter.fetch({
			model: { provider: "google-ai-ultra" },
			modelRegistry: {
				isUsingOAuth: () => true,
				getApiKeyForProvider: async () => undefined,
				getProviderAuth: async () => {
					throw new Error(`refresh failed for ${token}`);
				},
			},
		}, new AbortController().signal),
		(error: { code?: string; message: string }) => {
			assert.equal(error.code, "auth");
			assert.ok(!error.message.includes(token));
			return true;
		},
	);
});

for (const [label, status, body, expectedCode] of [
	["401 unauthorized", 401, "ya29.secret-token", "auth"],
	["402 payment required", 402, "{}", "entitlement"],
	["403 insufficient scope", 403, JSON.stringify({ error: { message: "Request had insufficient authentication scopes." } }), "auth"],
	["403 ineligible plan", 403, JSON.stringify({ error: { message: "Your Google account needs an active Google AI Ultra subscription. Please upgrade your tier." } }), "entitlement"],
	["403 service disabled", 403, JSON.stringify({ error: { details: [{ reason: "SERVICE_DISABLED" }] } }), "entitlement"],
	["403 generic", 403, JSON.stringify({ error: { message: "Forbidden" } }), "http"],
	["429 rate limited", 429, "{}", "http"],
	["503 server error", 503, "{}", "http"],
] as const) {
	test(`Google AI Ultra HTTP ${label} maps to ${expectedCode} without leaking body`, async (t) => {
		t.mock.method(globalThis, "fetch", async () => new Response(body, { status }));
		await assert.rejects(
			googleAiUltraAdapter.fetch(oauthContext("ya29.secret-token"), new AbortController().signal),
			(error: { code?: string; message: string }) => {
				assert.equal(error.code, expectedCode);
				assert.ok(!error.message.includes("ya29.secret-token"));
				return true;
			},
		);
	});
}

test("Google AI Ultra adapter rejects invalid JSON and empty payload", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("not json", { status: 200 }));
	await assert.rejects(
		googleAiUltraAdapter.fetch(oauthContext(), new AbortController().signal),
		(error: { code?: string }) => error.code === "invalid",
	);
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	await assert.rejects(
		googleAiUltraAdapter.fetch(oauthContext(), new AbortController().signal),
		(error: { code?: string }) => error.code === "invalid",
	);
});
