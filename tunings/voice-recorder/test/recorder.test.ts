import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	avfoundationInput,
	parseDirectShowAudioDevice,
	selectRecorderCommand,
	startRecording,
} from "../src/recorder.ts";
import { AudioError } from "../src/types.ts";

test("avfoundationInput defaults to macOS system default input instead of index 0", () => {
	assert.equal(avfoundationInput(null), ":default");
	assert.equal(avfoundationInput("MacBook Pro Microphone"), ":MacBook Pro Microphone");
	assert.equal(avfoundationInput("none:1"), "none:1");
});

test("selectRecorderCommand picks platform-appropriate backends in priority order", () => {
	const only = (...names: string[]) => (cmd: string) => names.includes(cmd);

	const macFfmpeg = selectRecorderCommand("darwin", only("ffmpeg", "swift"), {
		outputPath: "/tmp/out.wav",
		sampleRate: 16_000,
		device: null,
	});
	assert.equal(macFfmpeg?.backend, "ffmpeg");
	assert.equal(macFfmpeg?.stopMode, "stdin-q");
	assert.ok(macFfmpeg?.args.includes(":default"));

	const macSwift = selectRecorderCommand("darwin", only("swift"), {
		outputPath: "/tmp/out.wav",
		sampleRate: 16_000,
		device: null,
	});
	assert.equal(macSwift?.backend, "swift");
	assert.equal(macSwift?.stopMode, "stdin-eof");

	const linuxPw = selectRecorderCommand("linux", only("pw-record", "arecord", "ffmpeg"), {
		outputPath: "/tmp/out.wav",
		sampleRate: 16_000,
		device: "usb-mic",
	});
	assert.equal(linuxPw?.backend, "pw-record");
	assert.ok(linuxPw?.args.includes("usb-mic"));

	const linuxAlsa = selectRecorderCommand("linux", only("arecord"), {
		outputPath: "/tmp/out.wav",
		sampleRate: 16_000,
		device: null,
	});
	assert.equal(linuxAlsa?.backend, "arecord");

	const winFfmpeg = selectRecorderCommand("win32", only("ffmpeg"), {
		outputPath: "C:\\out.wav",
		sampleRate: 16_000,
		device: "Microphone (USB)",
	});
	assert.equal(winFfmpeg?.backend, "ffmpeg");
	assert.ok(winFfmpeg?.args.includes("audio=Microphone (USB)"));

	assert.equal(
		selectRecorderCommand("darwin", only(), { outputPath: "/tmp/out.wav", sampleRate: 16_000, device: null }),
		undefined,
	);
});

test("parseDirectShowAudioDevice extracts first DirectShow audio input name", () => {
	const stderr = [
		'[dshow @ 000001] "Integrated Webcam" (video)',
		'[dshow @ 000001] "Microphone Array (Realtek Audio)" (audio)',
	].join("\n");
	assert.equal(parseDirectShowAudioDevice(stderr), "Microphone Array (Realtek Audio)");
	assert.equal(parseDirectShowAudioDevice("no devices"), undefined);
});

test("startRecording fails cleanly when no recorder executable is available", async () => {
	const dir = await mkdtemp(join(tmpdir(), "voice-recorder-missing-"));
	await assert.rejects(
		startRecording({
			tempDir: dir,
			sampleRate: 16_000,
			device: null,
			platform: "darwin",
			hasCommand: () => false,
		}),
		(error: unknown) => error instanceof AudioError && error.code === "recorder_missing",
	);
});

test("startRecording stops cleanly, repairs WAV headers, and removes temporary files", async (t) => {
	if (process.platform === "win32") return;
	const dir = await mkdtemp(join(tmpdir(), "voice-recorder-proc-"));
	const binDir = join(dir, "bin");
	const tempDir = join(dir, "clips");
	await mkdtemp(join(dir, "unused-"));
	const fakeFfmpeg = join(dir, "ffmpeg");

	// Fake ffmpeg script that waits for "q" on stdin, writes an unfinalized WAV, and exits 0.
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const outPath = process.argv[process.argv.length - 1];
process.stdin.resume();
process.stdin.on("data", () => {
  const pcmBytes = 16000;
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(0xffffffff, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(0xffffffff, 40);
  buf.fill(7, 44);
  fs.writeFileSync(outPath, buf);
  process.exit(0);
});
`;
	await writeFile(fakeFfmpeg, script, "utf8");
	await chmod(fakeFfmpeg, 0o755);
	const originalPath = process.env.PATH ?? "";
	process.env.PATH = `${dir}:${originalPath}`;
	t.after(() => {
		process.env.PATH = originalPath;
		void binDir;
	});

	const recording = await startRecording({
		tempDir,
		sampleRate: 16_000,
		device: null,
		platform: "darwin",
		hasCommand: (cmd) => cmd === "ffmpeg",
	});
	assert.equal(recording.backend, "ffmpeg");
	const inspected = await recording.stop();
	assert.equal(inspected.format, "wav");
	assert.equal(inspected.durationSeconds, 0.5);
	assert.deepEqual(await readdir(tempDir), []);
});
