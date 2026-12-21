import { isAudioPath } from "./audio.ts";
import { formatClipMeta } from "./format.ts";
import type { AudioClip } from "./types.ts";

const STAGED_TOKEN_PATTERN = /\[audio\s+#(\d+)\]/gi;
const TRANSCRIPT_MARKER_PATTERN = /\[Audio: ([^\]\r\n]+?) #vr:([a-z0-9]{6,32})\]/g;
const AT_FILE_PATTERN = /(^|[\s([<{])@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`)\]>}]+))/g;

export type PromptAudioReference =
	| { kind: "staged"; index: number; raw: string; start: number; end: number }
	| { kind: "file"; path: string; raw: string; start: number; end: number };

export function sanitizeClipLabel(name: string): string {
	const cleaned = name.replace(/[\[\]#\r\n]+/g, " ").replace(/\s+/g, " ").trim();
	return cleaned || "audio";
}

export function formatStagedToken(index: number): string {
	return `[audio #${index}]`;
}

export function appendTokenToDraft(draft: string, token: string): string {
	if (draft.trim() === "") return `${token} `;
	if (/\s$/.test(draft)) return `${draft}${token} `;
	return `${draft} ${token} `;
}

export function removeStagedTokensFromDraft(draft: string): string {
	return draft
		.replace(/\s*\[audio\s+#\d+\]\s*/gi, " ")
		.replace(/^\s+|\s+$/g, "");
}

export function formatTranscriptMarker(
	clip: Pick<AudioClip, "id" | "name" | "durationSeconds" | "sizeBytes">,
): string {
	return `[Audio: ${sanitizeClipLabel(clip.name)} · ${formatClipMeta(clip)} #vr:${clip.id}]`;
}

export function stripMarkerIdsForDisplay(markdown: string): string {
	return markdown.replace(TRANSCRIPT_MARKER_PATTERN, "[Audio: $1]");
}

export function parseCommandPathArg(input: string): { path: string; rest: string } | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
		const quote = trimmed[0];
		const close = trimmed.indexOf(quote, 1);
		if (close === -1) return undefined;
		const path = trimmed.slice(1, close).trim();
		return path ? { path, rest: trimmed.slice(close + 1).trim() } : undefined;
	}
	let index = 0;
	let path = "";
	while (index < trimmed.length) {
		const char = trimmed[index];
		if (char === "\\" && index + 1 < trimmed.length && trimmed[index + 1] === " ") {
			path += " ";
			index += 2;
			continue;
		}
		if (/\s/.test(char)) break;
		path += char;
		index++;
	}
	return path ? { path, rest: trimmed.slice(index).trim() } : undefined;
}

export function hasTranscriptMarkers(text: string): boolean {
	TRANSCRIPT_MARKER_PATTERN.lastIndex = 0;
	return TRANSCRIPT_MARKER_PATTERN.test(text);
}

export function parsePromptAudioReferences(text: string): PromptAudioReference[] {
	const references: PromptAudioReference[] = [];

	STAGED_TOKEN_PATTERN.lastIndex = 0;
	for (let match = STAGED_TOKEN_PATTERN.exec(text); match !== null; match = STAGED_TOKEN_PATTERN.exec(text)) {
		const index = Number.parseInt(match[1], 10);
		if (Number.isInteger(index) && index > 0) {
			references.push({
				kind: "staged",
				index,
				raw: match[0],
				start: match.index,
				end: match.index + match[0].length,
			});
		}
	}

	AT_FILE_PATTERN.lastIndex = 0;
	for (let match = AT_FILE_PATTERN.exec(text); match !== null; match = AT_FILE_PATTERN.exec(text)) {
		const leading = match[1] ?? "";
		const rawPath = (match[2] ?? match[3] ?? match[4] ?? "").replace(/[.,;:!?]+$/, "");
		if (!rawPath || !isAudioPath(rawPath)) continue;
		const tokenStart = match.index + leading.length;
		const quoted = match[2] !== undefined || match[3] !== undefined;
		const tokenLength = quoted ? match[0].length - leading.length : 1 + rawPath.length;
		references.push({
			kind: "file",
			path: rawPath,
			raw: text.slice(tokenStart, tokenStart + tokenLength),
			start: tokenStart,
			end: tokenStart + tokenLength,
		});
	}

	references.sort((a, b) => a.start - b.start);
	return references;
}

export function replacePromptReferences(
	text: string,
	replacements: ReadonlyMap<PromptAudioReference, string>,
): string {
	if (replacements.size === 0) return text;
	const ordered = [...replacements.entries()].sort(([a], [b]) => a.start - b.start);
	let cursor = 0;
	let output = "";
	for (const [reference, replacement] of ordered) {
		if (reference.start < cursor) continue;
		output += text.slice(cursor, reference.start) + replacement;
		cursor = reference.end;
	}
	output += text.slice(cursor);
	return output;
}

export function resolveTranscriptMarkers(
	text: string,
	options: {
		modelSupported: boolean;
		defaultPrompt: string;
		hasClip: (id: string) => boolean;
	},
): { ids: string[]; text: string; changed: boolean } {
	if (!hasTranscriptMarkers(text)) {
		return { ids: [], text, changed: false };
	}

	const ids: string[] = [];
	const seen = new Set<string>();
	const textWithoutMarkers = text.replace(TRANSCRIPT_MARKER_PATTERN, "").trim();

	const rewritten = text.replace(TRANSCRIPT_MARKER_PATTERN, (_full, label: string, id: string) => {
		if (!options.modelSupported) {
			return `[Audio omitted: ${label} — active model does not support audio input]`;
		}
		if (!options.hasClip(id)) {
			return `[Audio omitted: ${label} — audio file is unavailable]`;
		}
		if (!seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
		return `[Audio: ${label}]`;
	});

	const needsFallbackPrompt =
		options.modelSupported &&
		ids.length > 0 &&
		textWithoutMarkers === "" &&
		options.defaultPrompt.trim() !== "";

	const finalText = needsFallbackPrompt
		? `${rewritten.trim()}\n${options.defaultPrompt.trim()}`
		: rewritten;

	return { ids, text: finalText, changed: true };
}
