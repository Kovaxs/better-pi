import { hasTranscriptMarkers, resolveTranscriptMarkers } from "../markers.ts";
import type { AudioAdapter, AudioFormat, InjectOptions, ModelDescriptor } from "../types.ts";

const VOXTRAL_AUDIO_FORMATS: readonly AudioFormat[] = Object.freeze([
	"wav",
	"mp3",
	"m4a",
	"aac",
	"ogg",
	"opus",
	"flac",
	"webm",
]);

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isVoxtralAudioModel(model: Pick<ModelDescriptor, "id">): boolean {
	return /voxtral-/i.test(model.id) && !/-tts(?:$|[-_/:])/i.test(model.id);
}

export const mistralConversationsAdapter: AudioAdapter = {
	apis: ["mistral-conversations"],
	label: "Mistral Voxtral input_audio",
	supportsModel(model) {
		return isVoxtralAudioModel(model);
	},
	supportedFormats() {
		return VOXTRAL_AUDIO_FORMATS;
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
				const chunks: unknown[] = [];
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					chunks.push({ type: "input_audio", inputAudio: clip.data });
				}
				chunks.push({ type: "text", text: resolved.text });
				return { ...message, content: chunks };
			}

			if (!Array.isArray(message.content)) return rawMessage;
			const hasOtherText = message.content.some((rawChunk) => {
				const chunk = record(rawChunk);
				return chunk?.type === "text" && typeof chunk.text === "string" && !hasTranscriptMarkers(chunk.text) && chunk.text.trim() !== "";
			});
			let messageChanged = false;
			const nextChunks: unknown[] = [];
			const audioChunks: unknown[] = [];
			for (const rawChunk of message.content) {
				const chunk = record(rawChunk);
				if (!chunk || chunk.type !== "text" || typeof chunk.text !== "string" || !hasTranscriptMarkers(chunk.text)) {
					nextChunks.push(rawChunk);
					continue;
				}
				const resolved = resolveTranscriptMarkers(chunk.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				messageChanged = true;
				nextChunks.push({ ...chunk, text: resolved.text });
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					audioChunks.push({ type: "input_audio", inputAudio: clip.data });
				}
			}
			if (!messageChanged) return rawMessage;
			changed = true;
			return { ...message, content: [...audioChunks, ...nextChunks] };
		});
		return changed ? { ...root, messages: nextMessages } : undefined;
	},
};

export const bedrockConverseAdapter: AudioAdapter = {
	apis: ["bedrock-converse-stream"],
	label: "Bedrock Converse AudioBlock",
	supportsModel(model) {
		return isVoxtralAudioModel(model);
	},
	supportedFormats() {
		return VOXTRAL_AUDIO_FORMATS;
	},
	inject(payload, resolveClip, options: InjectOptions) {
		const root = record(payload);
		if (!root || !Array.isArray(root.messages)) return undefined;
		let changed = false;
		const nextMessages = root.messages.map((rawMessage) => {
			const message = record(rawMessage);
			if (!message || message.role !== "user" || !Array.isArray(message.content)) return rawMessage;
			const hasOtherText = message.content.some((rawBlock) => {
				const block = record(rawBlock);
				return typeof block?.text === "string" && !hasTranscriptMarkers(block.text) && block.text.trim() !== "";
			});
			let messageChanged = false;
			const nextBlocks: unknown[] = [];
			const audioBlocks: unknown[] = [];
			for (const rawBlock of message.content) {
				const block = record(rawBlock);
				if (!block || typeof block.text !== "string" || !hasTranscriptMarkers(block.text)) {
					nextBlocks.push(rawBlock);
					continue;
				}
				const resolved = resolveTranscriptMarkers(block.text, {
					modelSupported: true,
					defaultPrompt: hasOtherText ? "" : options.defaultPrompt,
					hasClip: (id) => resolveClip(id) !== undefined,
				});
				messageChanged = true;
				nextBlocks.push({ ...block, text: resolved.text });
				for (const id of resolved.ids) {
					const clip = resolveClip(id);
					if (!clip) continue;
					audioBlocks.push({
						audio: {
							format: clip.format,
							source: { bytes: Uint8Array.from(Buffer.from(clip.data, "base64")) },
						},
					});
				}
			}
			if (!messageChanged) return rawMessage;
			changed = true;
			return { ...message, content: [...nextBlocks, ...audioBlocks] };
		});
		return changed ? { ...root, messages: nextMessages } : undefined;
	},
};
