import { ALL_AUDIO_FORMATS } from "../audio.ts";
import { hasTranscriptMarkers, resolveTranscriptMarkers } from "../markers.ts";
import type { AudioAdapter, AudioFormat, InjectOptions, LoadedAudioClip, ModelDescriptor } from "../types.ts";

const EXCLUDED_GOOGLE_MODELS = /(?:^|[-_/:])(?:imagen|veo|lyria|embedding)(?:$|[-_/:])|-(?:image|tts)(?:$|[-_/:])/i;
const GEMINI_AUDIO_MODELS = /gemini(?:-live)?-(?:2|3|4|flash|pro|carbon|hydrogen|neon|argon)/i;

const GOOGLE_MIME_TYPES: Readonly<Record<AudioFormat, string>> = {
	wav: "audio/wav",
	mp3: "audio/mp3",
	m4a: "audio/m4a",
	aac: "audio/aac",
	ogg: "audio/ogg",
	opus: "audio/opus",
	flac: "audio/flac",
	aiff: "audio/aiff",
	webm: "audio/webm",
};

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isGeminiAudioModel(model: Pick<ModelDescriptor, "id">): boolean {
	return GEMINI_AUDIO_MODELS.test(model.id) && !EXCLUDED_GOOGLE_MODELS.test(model.id);
}

export function googleMimeType(format: AudioFormat): string {
	return GOOGLE_MIME_TYPES[format];
}

export const googleGenerativeAiAdapter: AudioAdapter = {
	apis: ["google-generative-ai", "google-vertex"],
	label: "Google GenAI inlineData",
	supportsModel(model) {
		return isGeminiAudioModel(model);
	},
	supportedFormats() {
		return ALL_AUDIO_FORMATS;
	},
	inject(payload, resolveClip, options: InjectOptions) {
		const root = record(payload);
		if (!root || !Array.isArray(root.contents)) return undefined;
		let changed = false;
		const nextContents = root.contents.map((rawContent) => {
			const entry = record(rawContent);
			if (!entry || entry.role !== "user" || !Array.isArray(entry.parts)) return rawContent;
			const hasOtherText = entry.parts.some((rawPart) => {
				const part = record(rawPart);
				return typeof part?.text === "string" && !hasTranscriptMarkers(part.text) && part.text.trim() !== "";
			});
			let entryChanged = false;
			const nextParts: unknown[] = [];
			const audioParts: unknown[] = [];
			for (const rawPart of entry.parts) {
				const part = record(rawPart);
				if (!part || typeof part.text !== "string" || !hasTranscriptMarkers(part.text)) {
					nextParts.push(rawPart);
					continue;
				}
				const resolved = resolveTranscriptMarkers(part.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				entryChanged = true;
				nextParts.push({ ...part, text: resolved.text });
				for (const id of resolved.ids) {
					const clip: LoadedAudioClip | undefined = resolveClip(id);
					if (!clip) continue;
					audioParts.push({
						inlineData: {
							mimeType: googleMimeType(clip.format),
							data: clip.data,
						},
					});
				}
			}
			if (!entryChanged) return rawContent;
			changed = true;
			return { ...entry, parts: [...nextParts, ...audioParts] };
		});
		return changed ? { ...root, contents: nextContents } : undefined;
	},
};

export const googleInteractionsAdapter: AudioAdapter = {
	apis: ["google-interactions"],
	label: "Google Interactions audio content",
	supportsModel(model) {
		return isGeminiAudioModel(model);
	},
	supportedFormats() {
		return ALL_AUDIO_FORMATS;
	},
	inject(payload, resolveClip, options: InjectOptions) {
		const root = record(payload);
		if (!root || !Array.isArray(root.input)) return undefined;
		let changed = false;
		const nextInput = root.input.map((rawStep) => {
			const step = record(rawStep);
			if (!step || step.type !== "user_input" || !Array.isArray(step.content)) return rawStep;
			const hasOtherText = step.content.some((rawItem) => {
				const item = record(rawItem);
				return item?.type === "text" && typeof item.text === "string" && !hasTranscriptMarkers(item.text) && item.text.trim() !== "";
			});
			let stepChanged = false;
			const nextContent: unknown[] = [];
			const audioBlocks: unknown[] = [];
			for (const rawItem of step.content) {
				const item = record(rawItem);
				if (!item || item.type !== "text" || typeof item.text !== "string" || !hasTranscriptMarkers(item.text)) {
					nextContent.push(rawItem);
					continue;
				}
				const resolved = resolveTranscriptMarkers(item.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				stepChanged = true;
				nextContent.push({ ...item, text: resolved.text });
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					audioBlocks.push({
						type: "audio",
						mime_type: googleMimeType(clip.format),
						data: clip.data,
					});
				}
			}
			if (!stepChanged) return rawStep;
			changed = true;
			return { ...step, content: [...nextContent, ...audioBlocks] };
		});
		return changed ? { ...root, input: nextInput } : undefined;
	},
};
