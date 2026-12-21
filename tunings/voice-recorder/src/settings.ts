import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Settings } from "./types.ts";

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
	autoSend: false,
	maxSeconds: 300,
	warnSeconds: 240,
	maxMegabytes: 20,
	sampleRate: 16_000,
	keepClips: 50,
	device: null,
	defaultPrompt: "Follow the spoken instructions or answer the question in the attached audio.",
	extraModels: [],
});

const MAX_EXTRA_MODELS = 64;

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseExtraModels(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const models: string[] = [];
	for (const entry of value) {
		if (models.length >= MAX_EXTRA_MODELS) break;
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (trimmed && !models.includes(trimmed)) models.push(trimmed);
	}
	return models;
}

export function validateSettings(value: unknown): Settings {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { ...DEFAULT_SETTINGS, extraModels: [] };
	}
	const input = value as Record<string, unknown>;
	const rawMax = numberOr(input.maxSeconds, DEFAULT_SETTINGS.maxSeconds);
	const maxSeconds = rawMax > 0 ? clampInt(rawMax, 5, 3_600) : DEFAULT_SETTINGS.maxSeconds;
	const defaultWarn = Math.min(DEFAULT_SETTINGS.warnSeconds, maxSeconds);
	const rawWarn = numberOr(input.warnSeconds, defaultWarn);
	const warnSeconds = rawWarn > 0 ? clampInt(rawWarn, 1, maxSeconds) : defaultWarn;
	const rawMb = numberOr(input.maxMegabytes, DEFAULT_SETTINGS.maxMegabytes);
	const maxMegabytes = rawMb > 0 ? clampInt(rawMb, 1, 100) : DEFAULT_SETTINGS.maxMegabytes;
	const rawRate = numberOr(input.sampleRate, DEFAULT_SETTINGS.sampleRate);
	const sampleRate = rawRate > 0 ? clampInt(rawRate, 8_000, 48_000) : DEFAULT_SETTINGS.sampleRate;
	const rawKeep = numberOr(input.keepClips, DEFAULT_SETTINGS.keepClips);
	const keepClips = rawKeep > 0 ? clampInt(rawKeep, 5, 500) : DEFAULT_SETTINGS.keepClips;
	const device = typeof input.device === "string" && input.device.trim() !== ""
		? input.device.trim()
		: null;
	const defaultPrompt = typeof input.defaultPrompt === "string" && input.defaultPrompt.trim() !== ""
		? input.defaultPrompt.trim()
		: DEFAULT_SETTINGS.defaultPrompt;
	return {
		autoSend: typeof input.autoSend === "boolean" ? input.autoSend : DEFAULT_SETTINGS.autoSend,
		maxSeconds,
		warnSeconds,
		maxMegabytes,
		sampleRate,
		keepClips,
		device,
		defaultPrompt,
		extraModels: parseExtraModels(input.extraModels),
	};
}

export async function loadSettings(path: string): Promise<Settings> {
	try {
		return validateSettings(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return { ...DEFAULT_SETTINGS, extraModels: [] };
	}
}

export async function saveSettings(path: string, settings: Settings): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(validateSettings(settings), null, 2)}\n`, "utf8");
}
