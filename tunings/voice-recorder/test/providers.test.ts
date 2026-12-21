import assert from "node:assert/strict";
import test from "node:test";
import {
	adapterFor,
	extractPayloadMarkerIds,
	supportedFormatsFor,
	supportsAudio,
	transformProviderPayload,
} from "../src/providers/index.ts";
import type { LoadedAudioClip, ModelDescriptor } from "../src/types.ts";

const clip: LoadedAudioClip = {
	id: "a1b2c3d4e5f6",
	name: "voice-1.wav",
	filePath: "/tmp/a1b2c3d4e5f6.wav",
	format: "wav",
	mimeType: "audio/wav",
	sizeBytes: 32_044,
	durationSeconds: 1,
	createdAt: 100_000,
	data: Buffer.from("RIFFDATA").toString("base64"),
};

const marker = "[Audio: voice-1.wav · 0:01 #vr:a1b2c3d4e5f6]";
const defaultPrompt = "Follow the spoken instructions.";

function model(provider: string, id: string, api: string): ModelDescriptor {
	return { provider, id, api };
}

test("supportsAudio and supportedFormatsFor match supported model families per API", () => {
	assert.equal(supportsAudio(model("google", "gemini-4-hydrogen", "google-generative-ai")), true);
	assert.equal(supportsAudio(model("google-vertex", "gemini-3.8-flash", "google-vertex")), true);
	assert.equal(supportsAudio(model("google-ai-ultra", "gemini-4-carbon", "google-interactions")), true);
	assert.equal(supportsAudio(model("openrouter", "google/gemini-3-pro-image", "openai-completions")), false);
	assert.equal(supportsAudio(model("openrouter", "openai/gpt-audio", "openai-completions")), true);
	assert.equal(supportsAudio(model("openrouter", "qwen/qwen3.8-omni-flash", "openai-completions")), true);
	assert.equal(supportsAudio(model("openrouter", "mistralai/voxtral-small-24b-2507", "openai-completions")), true);
	assert.equal(supportsAudio(model("openrouter", "openrouter/auto", "openai-completions")), true);
	assert.equal(supportsAudio(model("openai", "gpt-6.3-astra", "openai-responses")), true);
	assert.equal(supportsAudio(model("openai", "gpt-5.4", "openai-responses")), false);
	assert.equal(supportsAudio(model("mistral", "voxtral-small-latest", "mistral-conversations")), true);
	assert.equal(supportsAudio(model("mistral", "mistral-large-latest", "mistral-conversations")), false);
	assert.equal(supportsAudio(model("amazon-bedrock", "mistral.voxtral-small-24b-2507", "bedrock-converse-stream")), true);
	assert.equal(supportsAudio(model("anthropic", "claude-sonnet-4-5", "anthropic-messages")), false);

	// extraModels enables custom audio models on supported APIs, never on unsupported APIs.
	assert.equal(supportsAudio(model("ollama", "my-audio-7b", "openai-completions"), ["ollama/*audio*"]), true);
	assert.equal(supportsAudio(model("anthropic", "claude-sonnet-4-5", "anthropic-messages"), ["*"]), false);

	assert.deepEqual(supportedFormatsFor(model("openrouter", "openai/gpt-audio", "openai-completions")), ["wav", "mp3"]);
	assert.ok(supportedFormatsFor(model("google-ai-ultra", "gemini-4-carbon", "google-interactions")).includes("m4a"));
	assert.ok(adapterFor("google-interactions"));
});

test("Google Generative AI adapter injects inlineData and preserves AbortSignal config reference", () => {
	const controller = new AbortController();
	const config = { abortSignal: controller.signal, systemInstruction: "Be concise" };
	const payload = {
		model: "gemini-4-hydrogen",
		contents: [
			{ role: "user", parts: [{ text: `${marker} Summarize this` }] },
		],
		config,
	};
	assert.deepEqual(extractPayloadMarkerIds(payload), ["a1b2c3d4e5f6"]);
	const next = transformProviderPayload(
		payload,
		model("google", "gemini-4-hydrogen", "google-generative-ai"),
		(id) => (id === clip.id ? clip : undefined),
		{ defaultPrompt },
	) as typeof payload;
	assert.equal(next.config, config);
	assert.equal(next.config.abortSignal, controller.signal);
	assert.deepEqual(next.contents, [
		{
			role: "user",
			parts: [
				{ text: "[Audio: voice-1.wav · 0:01] Summarize this" },
				{ inlineData: { mimeType: "audio/wav", data: clip.data } },
			],
		},
	]);
});

test("Google Interactions adapter injects type: audio blocks with mime_type for google-ai-ultra", () => {
	const m4aClip: LoadedAudioClip = { ...clip, format: "m4a", mimeType: "audio/mp4" };
	const payload = {
		model: "gemini-4-carbon",
		store: false,
		stream: true,
		input: [
			{ type: "user_input", content: [{ type: "text", text: marker }] },
		],
	};
	const next = transformProviderPayload(
		payload,
		model("google-ai-ultra", "gemini-4-carbon", "google-interactions"),
		(id) => (id === m4aClip.id ? m4aClip : undefined),
		{ defaultPrompt },
	) as { input: unknown[] };
	assert.deepEqual(next.input, [
		{
			type: "user_input",
			content: [
				{ type: "text", text: `[Audio: voice-1.wav · 0:01]\n${defaultPrompt}` },
				{ type: "audio", mime_type: "audio/m4a", data: m4aClip.data },
			],
		},
	]);
});

test("OpenAI Chat Completions and Responses adapters use their distinct input_audio wire schemas", () => {
	const chatPayload = {
		model: "openai/gpt-audio",
		messages: [
			{ role: "user", content: `${marker} Transcribe` },
		],
	};
	const nextChat = transformProviderPayload(
		chatPayload,
		model("openrouter", "openai/gpt-audio", "openai-completions"),
		(id) => (id === clip.id ? clip : undefined),
		{ defaultPrompt },
	) as { messages: unknown[] };
	assert.deepEqual(nextChat.messages, [
		{
			role: "user",
			content: [
				{ type: "text", text: "[Audio: voice-1.wav · 0:01] Transcribe" },
				{ type: "input_audio", input_audio: { data: clip.data, format: "wav" } },
			],
		},
	]);

	const responsesPayload = {
		model: "gpt-6.3-astra",
		input: [
			{ role: "user", content: [{ type: "input_text", text: `${marker} What happened?` }] },
		],
	};
	const nextResponses = transformProviderPayload(
		responsesPayload,
		model("openai", "gpt-6.3-astra", "openai-responses"),
		(id) => (id === clip.id ? clip : undefined),
		{ defaultPrompt },
	) as { input: unknown[] };
	assert.deepEqual(nextResponses.input, [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "[Audio: voice-1.wav · 0:01] What happened?" },
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${clip.data}` },
			],
		},
	]);
});

test("Mistral Conversations and Bedrock Converse adapters inject Voxtral audio chunks", () => {
	const mistralPayload = {
		model: "voxtral-small-latest",
		messages: [{ role: "user", content: `${marker} Key action items?` }],
	};
	const nextMistral = transformProviderPayload(
		mistralPayload,
		model("mistral", "voxtral-small-latest", "mistral-conversations"),
		(id) => (id === clip.id ? clip : undefined),
		{ defaultPrompt },
	) as { messages: unknown[] };
	assert.deepEqual(nextMistral.messages, [
		{
			role: "user",
			content: [
				{ type: "input_audio", inputAudio: clip.data },
				{ type: "text", text: "[Audio: voice-1.wav · 0:01] Key action items?" },
			],
		},
	]);

	const bedrockPayload = {
		modelId: "mistral.voxtral-small-24b-2507",
		messages: [{ role: "user", content: [{ text: `${marker} Key action items?` }] }],
	};
	const nextBedrock = transformProviderPayload(
		bedrockPayload,
		model("amazon-bedrock", "mistral.voxtral-small-24b-2507", "bedrock-converse-stream"),
		(id) => (id === clip.id ? clip : undefined),
		{ defaultPrompt },
	) as { messages: { role: string; content: Record<string, unknown>[] }[] };
	assert.equal(nextBedrock.messages[0].content[0].text, "[Audio: voice-1.wav · 0:01] Key action items?");
	const audioBlock = nextBedrock.messages[0].content[1].audio as { format: string; source: { bytes: Uint8Array } };
	assert.equal(audioBlock.format, "wav");
	assert.ok(audioBlock.source.bytes instanceof Uint8Array);
	assert.equal(Buffer.from(audioBlock.source.bytes).toString("utf8"), "RIFFDATA");
});

test("payloads without markers return undefined and unsupported models downgrade markers safely", () => {
	const plainPayload = {
		model: "gemini-4-hydrogen",
		contents: [{ role: "user", parts: [{ text: "Hello there" }] }],
	};
	assert.equal(
		transformProviderPayload(
			plainPayload,
			model("google", "gemini-4-hydrogen", "google-generative-ai"),
			() => clip,
			{ defaultPrompt },
		),
		undefined,
	);

	const claudePayload = {
		model: "claude-sonnet-4-5",
		messages: [{ role: "user", content: [{ type: "text", text: `${marker} Follow-up question` }] }],
	};
	const downgraded = transformProviderPayload(
		claudePayload,
		model("anthropic", "claude-sonnet-4-5", "anthropic-messages"),
		() => clip,
		{ defaultPrompt },
	) as { messages: { content: { text: string }[] }[] };
	assert.equal(
		downgraded.messages[0].content[0].text,
		"[Audio omitted: voice-1.wav · 0:01 — active model does not support audio input] Follow-up question",
	);
});
