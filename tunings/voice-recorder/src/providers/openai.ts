import { ALL_AUDIO_FORMATS, mimeTypeForFormat } from "../audio.ts";
import { hasTranscriptMarkers, resolveTranscriptMarkers } from "../markers.ts";
import type { AudioAdapter, AudioFormat, InjectOptions, ModelDescriptor } from "../types.ts";
import { isGeminiAudioModel } from "./google.ts";

const STRICT_OPENAI_CHAT_AUDIO = /gpt-(?:4o(?:-mini)?-)?audio/i;
const OPENAI_RESPONSES_AUDIO = /gpt-(?:6(?:\.\d+)?-)?astra/i;
const EXCLUDED_AUDIO_MODELS = /(?:^|[-_/:])(?:imagen|veo|lyria|embedding)(?:$|[-_/:])|-(?:image|tts)(?:$|[-_/:])/i;
const OPENAI_CHAT_AUDIO_MODELS = [
	STRICT_OPENAI_CHAT_AUDIO,
	OPENAI_RESPONSES_AUDIO,
	/voxtral-/i,
	/qwen[\w.-]*-omni/i,
	/nemotron[\w.-]*-omni/i,
	/mimo-v2\.6/i,
	/(?:^|\/)muse-(?:ember|spark|wonder)/i,
	/(?:^|\/)inkling(?:-|$|:)/i,
	/perceptron-mk1\.5/i,
	/ultravox/i,
	/phi-4-multimodal/i,
	/^openrouter\/auto(?:$|-|:)/i,
];

const STRICT_OPENAI_FORMATS: readonly AudioFormat[] = Object.freeze(["wav", "mp3"]);
const RESPONSES_AUDIO_FORMATS: readonly AudioFormat[] = Object.freeze(["wav", "mp3", "m4a", "ogg", "webm"]);

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isOpenAiChatAudioModel(model: Pick<ModelDescriptor, "id">): boolean {
	if (EXCLUDED_AUDIO_MODELS.test(model.id)) return false;
	if (isGeminiAudioModel(model)) return true;
	return OPENAI_CHAT_AUDIO_MODELS.some((pattern) => pattern.test(model.id));
}

export const openAiCompletionsAdapter: AudioAdapter = {
	apis: ["openai-completions"],
	label: "OpenAI Chat Completions input_audio",
	supportsModel(model) {
		return isOpenAiChatAudioModel(model);
	},
	supportedFormats(model) {
		return STRICT_OPENAI_CHAT_AUDIO.test(model.id) ? STRICT_OPENAI_FORMATS : ALL_AUDIO_FORMATS;
	},
	inject(payload, resolveClip, options: InjectOptions) {
		const root = record(payload);
		if (!root || !Array.isArray(root.messages)) return undefined;
		let changed = false;
		const nextMessages = root.messages.map((rawMessage) => {
			const message = record(rawMessage);
			if (!message || message.role !== "user") return rawMessage;

			if (typeof message.content === "string") {
				if (!hasTranscriptMarkers(message.content)) return rawMessage;
				const resolved = resolveTranscriptMarkers(message.content, {
					modelSupported: true,
					defaultPrompt: options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				changed = true;
				const parts: unknown[] = [{ type: "text", text: resolved.text }];
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					parts.push({
						type: "input_audio",
						input_audio: { data: clip.data, format: clip.format },
					});
				}
				return { ...message, content: parts };
			}

			if (!Array.isArray(message.content)) return rawMessage;
			const hasOtherText = message.content.some((rawPart) => {
				const part = record(rawPart);
				return part?.type === "text" && typeof part.text === "string" && !hasTranscriptMarkers(part.text) && part.text.trim() !== "";
			});
			let messageChanged = false;
			const nextParts: unknown[] = [];
			const audioParts: unknown[] = [];
			for (const rawPart of message.content) {
				const part = record(rawPart);
				if (!part || part.type !== "text" || typeof part.text !== "string" || !hasTranscriptMarkers(part.text)) {
					nextParts.push(rawPart);
					continue;
				}
				const resolved = resolveTranscriptMarkers(part.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				messageChanged = true;
				nextParts.push({ ...part, text: resolved.text });
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					audioParts.push({
						type: "input_audio",
						input_audio: { data: clip.data, format: clip.format },
					});
				}
			}
			if (!messageChanged) return rawMessage;
			changed = true;
			return { ...message, content: [...nextParts, ...audioParts] };
		});
		return changed ? { ...root, messages: nextMessages } : undefined;
	},
};

export const openAiResponsesAdapter: AudioAdapter = {
	apis: ["openai-responses", "azure-openai-responses", "openai-codex-responses"],
	label: "OpenAI Responses input_audio",
	supportsModel(model) {
		return OPENAI_RESPONSES_AUDIO.test(model.id) && !EXCLUDED_AUDIO_MODELS.test(model.id);
	},
	supportedFormats() {
		return RESPONSES_AUDIO_FORMATS;
	},
	inject(payload, resolveClip, options: InjectOptions) {
		const root = record(payload);
		if (!root || !Array.isArray(root.input)) return undefined;
		let changed = false;
		const nextInput = root.input.map((rawItem) => {
			const item = record(rawItem);
			if (!item || item.role !== "user") return rawItem;

			if (typeof item.content === "string") {
				if (!hasTranscriptMarkers(item.content)) return rawItem;
				const resolved = resolveTranscriptMarkers(item.content, {
					modelSupported: true,
					defaultPrompt: options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				changed = true;
				const parts: unknown[] = [{ type: "input_text", text: resolved.text }];
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					parts.push({
						type: "input_audio",
						audio_url: `data:${mimeTypeForFormat(clip.format)};base64,${clip.data}`,
					});
				}
				return { ...item, content: parts };
			}

			if (!Array.isArray(item.content)) return rawItem;
			const hasOtherText = item.content.some((rawPart) => {
				const part = record(rawPart);
				return part?.type === "input_text" && typeof part.text === "string" && !hasTranscriptMarkers(part.text) && part.text.trim() !== "";
			});
			let itemChanged = false;
			const nextParts: unknown[] = [];
			const audioParts: unknown[] = [];
			for (const rawPart of item.content) {
				const part = record(rawPart);
				if (!part || part.type !== "input_text" || typeof part.text !== "string" || !hasTranscriptMarkers(part.text)) {
					nextParts.push(rawPart);
					continue;
				}
				const resolved = resolveTranscriptMarkers(part.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				itemChanged = true;
				nextParts.push({ ...part, text: resolved.text });
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					audioParts.push({
						type: "input_audio",
						audio_url: `data:${mimeTypeForFormat(clip.format)};base64,${clip.data}`,
					});
				}
			}
			if (!itemChanged) return rawItem;
			changed = true;
			return { ...item, content: [...nextParts, ...audioParts] };
		});
		return changed ? { ...root, input: nextInput } : undefined;
	},
};
