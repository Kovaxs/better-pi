import assert from "node:assert/strict";
import test from "node:test";
import {
	formatByteSize,
	formatClipDuration,
	formatWidgetLine,
	recordingLevel,
} from "../src/format.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import type { StagedClip } from "../src/types.ts";

const stagedClip: StagedClip = {
	index: 1,
	clip: {
		id: "a1b2c3d4e5f6",
		name: "voice-1.wav",
		filePath: "/tmp/a1b2c3d4e5f6.wav",
		format: "wav",
		mimeType: "audio/wav",
		sizeBytes: 229_376,
		durationSeconds: 7,
		createdAt: 100_000,
	},
};

test("duration and byte size format cleanly", () => {
	assert.equal(formatClipDuration(undefined), undefined);
	assert.equal(formatClipDuration(-1), undefined);
	assert.equal(formatClipDuration(0), "0:00");
	assert.equal(formatClipDuration(7.4), "0:07");
	assert.equal(formatClipDuration(83), "1:23");
	assert.equal(formatClipDuration(3_661), "1:01:01");

	assert.equal(formatByteSize(0), "0 B");
	assert.equal(formatByteSize(512), "512 B");
	assert.equal(formatByteSize(1_024), "1 KB");
	assert.equal(formatByteSize(229_376), "224 KB");
	assert.equal(formatByteSize(2.5 * 1024 * 1024), "2.5 MB");
});

test("recording threshold levels follow warnSeconds and maxSeconds", () => {
	assert.equal(recordingLevel(10, DEFAULT_SETTINGS), "normal");
	assert.equal(recordingLevel(240, DEFAULT_SETTINGS), "warning");
	assert.equal(recordingLevel(300, DEFAULT_SETTINGS), "error");
});

test("widget line right-aligns and degrades gracefully on narrow widths", () => {
	assert.equal(formatWidgetLine({ kind: "idle" }, 80, DEFAULT_SETTINGS), undefined);
	assert.equal(formatWidgetLine({ kind: "recording", elapsedSeconds: 7 }, 0, DEFAULT_SETTINGS), undefined);

	const fullRecording = formatWidgetLine({ kind: "recording", elapsedSeconds: 7 }, 80, DEFAULT_SETTINGS);
	assert.equal(fullRecording?.length, 80);
	assert.ok(fullRecording?.endsWith("● rec 0:07 / 5:00  ·  ctrl+shift+r stop  ·  /voice-recorder cancel"));

	const mediumRecording = formatWidgetLine({ kind: "recording", elapsedSeconds: 7 }, 45, DEFAULT_SETTINGS);
	assert.equal(mediumRecording?.length, 45);
	assert.ok(mediumRecording?.endsWith("● rec 0:07 / 5:00  ·  ctrl+shift+r stop"));

	const minimalRecording = formatWidgetLine({ kind: "recording", elapsedSeconds: 7 }, 14, DEFAULT_SETTINGS);
	assert.equal(minimalRecording, "    ● rec 0:07");
	assert.equal(formatWidgetLine({ kind: "recording", elapsedSeconds: 7 }, 6, DEFAULT_SETTINGS), undefined);
});

test("staged widget line reflects model audio support and styles warning when unsupported", () => {
	const levels: string[] = [];
	const supported = formatWidgetLine(
		{ kind: "staged", clips: [stagedClip], modelSupported: true },
		80,
		DEFAULT_SETTINGS,
		{
			style: (text, level) => {
				levels.push(level);
				return text;
			},
		},
	);
	assert.equal(supported?.length, 80);
	assert.ok(supported?.includes("♪ #1 voice-1.wav (0:07, 224 KB)"));
	assert.ok(levels.includes("normal"));
	assert.ok(levels.includes("dim"));

	const warnLevels: string[] = [];
	const unsupported = formatWidgetLine(
		{
			kind: "staged",
			clips: [stagedClip],
			modelSupported: false,
			modelLabel: "claude-sonnet-4-5",
		},
		80,
		DEFAULT_SETTINGS,
		{
			style: (text, level) => {
				warnLevels.push(level);
				return text;
			},
		},
	);
	assert.ok(unsupported?.includes("claude-sonnet-4-5 does not support audio"));
	assert.ok(warnLevels.every((level) => level === "warning"));
});
