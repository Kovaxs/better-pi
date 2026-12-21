import assert from "node:assert/strict";
import test from "node:test";
import {
	appendTokenToDraft,
	formatStagedToken,
	formatTranscriptMarker,
	parseCommandPathArg,
	parsePromptAudioReferences,
	removeStagedTokensFromDraft,
	replacePromptReferences,
	resolveTranscriptMarkers,
	stripMarkerIdsForDisplay,
} from "../src/markers.ts";

test("draft token insertion and removal keep surrounding prose intact", () => {
	assert.equal(appendTokenToDraft("", formatStagedToken(1)), "[audio #1] ");
	assert.equal(appendTokenToDraft("Summarize", formatStagedToken(2)), "Summarize [audio #2] ");
	assert.equal(removeStagedTokensFromDraft("[audio #1] Summarize [audio #2] now"), "Summarize now");
	assert.equal(removeStagedTokensFromDraft("[audio #1] "), "");
});

test("parsePromptAudioReferences extracts staged tokens and @file audio paths without matching emails", () => {
	const prompt = 'Email me@company.wav about [audio #1], @notes/call.mp3, and @"Voice Memos/Take 2.m4a" vs @src/index.ts.';
	const refs = parsePromptAudioReferences(prompt);
	assert.deepEqual(
		refs.map((ref) => (ref.kind === "staged" ? `#${ref.index}` : ref.path)),
		["#1", "notes/call.mp3", "Voice Memos/Take 2.m4a"],
	);

	const replacements = new Map(refs.map((ref, idx) => [ref, `<M${idx + 1}>`]));
	assert.equal(
		replacePromptReferences(prompt, replacements),
		"Email me@company.wav about <M1>, <M2>, and <M3> vs @src/index.ts.",
	);
});

test("parseCommandPathArg supports quoted, escaped-space, and plain paths with trailing prompt text", () => {
	assert.deepEqual(parseCommandPathArg('"/tmp/Voice Memo.m4a" summarize this'), {
		path: "/tmp/Voice Memo.m4a",
		rest: "summarize this",
	});
	assert.deepEqual(parseCommandPathArg("'/tmp/Take 1.wav'"), {
		path: "/tmp/Take 1.wav",
		rest: "",
	});
	assert.deepEqual(parseCommandPathArg("/tmp/My\\ Recording.wav translate"), {
		path: "/tmp/My Recording.wav",
		rest: "translate",
	});
	assert.equal(parseCommandPathArg('"/tmp/unclosed.wav'), undefined);
	assert.equal(parseCommandPathArg("   "), undefined);
});

test("transcript markers hide internal IDs in display and inject fallback prompt only when voice-only", () => {
	const marker = formatTranscriptMarker({
		id: "a1b2c3d4e5f6",
		name: "voice[1]#bad.wav",
		sizeBytes: 160_000,
		durationSeconds: 5,
	});
	assert.equal(marker, "[Audio: voice 1 bad.wav · 0:05 #vr:a1b2c3d4e5f6]");
	assert.equal(stripMarkerIdsForDisplay(`Hello ${marker}`), "Hello [Audio: voice 1 bad.wav · 0:05]");

	const voiceOnly = resolveTranscriptMarkers(marker, {
		modelSupported: true,
		defaultPrompt: "Follow the spoken instructions.",
		hasClip: (id) => id === "a1b2c3d4e5f6",
	});
	assert.deepEqual(voiceOnly.ids, ["a1b2c3d4e5f6"]);
	assert.equal(voiceOnly.text, "[Audio: voice 1 bad.wav · 0:05]\nFollow the spoken instructions.");

	const withText = resolveTranscriptMarkers(`${marker} Translate to French`, {
		modelSupported: true,
		defaultPrompt: "Follow the spoken instructions.",
		hasClip: () => true,
	});
	assert.equal(withText.text, "[Audio: voice 1 bad.wav · 0:05] Translate to French");

	const missing = resolveTranscriptMarkers(marker, {
		modelSupported: true,
		defaultPrompt: "Follow the spoken instructions.",
		hasClip: () => false,
	});
	assert.deepEqual(missing.ids, []);
	assert.equal(missing.text, "[Audio omitted: voice 1 bad.wav · 0:05 — audio file is unavailable]");

	const downgraded = resolveTranscriptMarkers(marker, {
		modelSupported: false,
		defaultPrompt: "Follow the spoken instructions.",
		hasClip: () => true,
	});
	assert.deepEqual(downgraded.ids, []);
	assert.equal(downgraded.text, "[Audio omitted: voice 1 bad.wav · 0:05 — active model does not support audio input]");
});
