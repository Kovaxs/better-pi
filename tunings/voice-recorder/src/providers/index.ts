import { hasTranscriptMarkers, resolveTranscriptMarkers } from "../markers.ts";
import type { AudioAdapter, AudioFormat, LoadedAudioClip, ModelDescriptor } from "../types.ts";
import { googleGenerativeAiAdapter, googleInteractionsAdapter } from "./google.ts";
import { bedrockConverseAdapter, mistralConversationsAdapter } from "./mistral.ts";
import { openAiCompletionsAdapter, openAiResponsesAdapter } from "./openai.ts";

const adapters: readonly AudioAdapter[] = [
	googleGenerativeAiAdapter,
	googleInteractionsAdapter,
	openAiCompletionsAdapter,
	openAiResponsesAdapter,
	mistralConversationsAdapter,
	bedrockConverseAdapter,
];

const MARKER_ID_SCAN = /\[Audio: [^\]\r\n]+? #vr:([a-z0-9]{6,32})\]/g;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function globToRegExp(pattern: string): RegExp {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

export function adapterFor(api: string | undefined): AudioAdapter | undefined {
	if (!api) return undefined;
	return adapters.find((adapter) => (adapter.apis as readonly string[]).includes(api));
}

export function matchesExtraModels(model: ModelDescriptor, extraModels: readonly string[] = []): boolean {
	if (extraModels.length === 0) return false;
	const candidates = [model.id, `${model.provider}/${model.id}`];
	return extraModels.some((rawPattern) => {
		const pattern = rawPattern.trim();
		if (!pattern) return false;
		const regex = globToRegExp(pattern);
		return candidates.some((candidate) => regex.test(candidate));
	});
}

export function supportsAudio(model: ModelDescriptor | undefined, extraModels: readonly string[] = []): boolean {
	if (!model) return false;
	const adapter = adapterFor(model.api);
	if (!adapter) return false;
	return adapter.supportsModel(model) || matchesExtraModels(model, extraModels);
}

export function supportedFormatsFor(
	model: ModelDescriptor | undefined,
	extraModels: readonly string[] = [],
): readonly AudioFormat[] {
	if (!model || !supportsAudio(model, extraModels)) return [];
	return adapterFor(model.api)?.supportedFormats(model) ?? [];
}

function collectMarkerIds(value: unknown, ids: Set<string>, depth = 0): void {
	if (depth > 8 || value == null) return;
	if (typeof value === "string") {
		if (!hasTranscriptMarkers(value)) return;
		MARKER_ID_SCAN.lastIndex = 0;
		for (let match = MARKER_ID_SCAN.exec(value); match !== null; match = MARKER_ID_SCAN.exec(value)) {
			ids.add(match[1]);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectMarkerIds(item, ids, depth + 1);
		return;
	}
	const obj = record(value);
	if (!obj) return;
	for (const [key, entry] of Object.entries(obj)) {
		if (key === "tools" || key === "system" || key === "system_instruction" || key === "instructions") continue;
		collectMarkerIds(entry, ids, depth + 1);
	}
}

export function extractPayloadMarkerIds(payload: unknown): string[] {
	const root = record(payload);
	if (!root) return [];
	const ids = new Set<string>();
	for (const key of ["messages", "contents", "input", "context"] as const) {
		if (key in root) collectMarkerIds(root[key], ids);
	}
	return [...ids];
}

function downgradeValue(value: unknown, depth = 0): { next: unknown; changed: boolean } {
	if (depth > 8 || value == null) return { next: value, changed: false };
	if (typeof value === "string") {
		if (!hasTranscriptMarkers(value)) return { next: value, changed: false };
		const resolved = resolveTranscriptMarkers(value, {
			modelSupported: false,
			defaultPrompt: "",
			hasClip: () => false,
		});
		return { next: resolved.text, changed: resolved.changed };
	}
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const result = downgradeValue(item, depth + 1);
			if (result.changed) changed = true;
			return result.next;
		});
		return changed ? { next, changed: true } : { next: value, changed: false };
	}
	const obj = record(value);
	if (!obj || obj instanceof Uint8Array) return { next: value, changed: false };
	let changed = false;
	const copy: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(obj)) {
		if (key === "tools" || key === "config" || key === "system" || key === "system_instruction" || key === "instructions") {
			copy[key] = entry;
			continue;
		}
		const result = downgradeValue(entry, depth + 1);
		if (result.changed) changed = true;
		copy[key] = result.next;
	}
	return changed ? { next: copy, changed: true } : { next: value, changed: false };
}

export function downgradePayloadMarkers(payload: unknown): unknown {
	const root = record(payload);
	if (!root) return undefined;
	let changed = false;
	const next: Record<string, unknown> = { ...root };
	for (const key of ["messages", "contents", "input", "context"] as const) {
		if (!(key in root)) continue;
		const result = downgradeValue(root[key]);
		if (result.changed) {
			next[key] = result.next;
			changed = true;
		}
	}
	return changed ? next : undefined;
}

export function transformProviderPayload(
	payload: unknown,
	model: ModelDescriptor | undefined,
	resolveClip: (id: string) => LoadedAudioClip | undefined,
	options: { defaultPrompt: string; extraModels?: readonly string[] },
): unknown {
	if (!supportsAudio(model, options.extraModels)) {
		return downgradePayloadMarkers(payload);
	}
	const adapter = adapterFor(model?.api);
	return adapter?.inject(payload, resolveClip, { defaultPrompt: options.defaultPrompt });
}
