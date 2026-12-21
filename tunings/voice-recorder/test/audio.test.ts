import assert from "node:assert/strict";
import test from "node:test";
import {
	detectAudioFormat,
	inspectAudioBuffer,
	parseFlacDuration,
	parseWavInfo,
	repairWavHeader,
} from "../src/audio.ts";
import { AudioError } from "../src/types.ts";

function buildWav(options: {
	sampleRate?: number;
	channels?: number;
	bitsPerSample?: number;
	pcmBytes?: number;
	riffSizeOverride?: number;
	dataSizeOverride?: number;
} = {}): Buffer {
	const sampleRate = options.sampleRate ?? 16_000;
	const channels = options.channels ?? 1;
	const bitsPerSample = options.bitsPerSample ?? 16;
	const pcmBytes = options.pcmBytes ?? 32_000;
	const byteRate = (sampleRate * channels * bitsPerSample) / 8;
	const blockAlign = (channels * bitsPerSample) / 8;
	const buffer = Buffer.alloc(44 + pcmBytes);
	buffer.write("RIFF", 0, "ascii");
	buffer.writeUInt32LE(options.riffSizeOverride ?? 36 + pcmBytes, 4);
	buffer.write("WAVE", 8, "ascii");
	buffer.write("fmt ", 12, "ascii");
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(channels, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE(byteRate, 28);
	buffer.writeUInt16LE(blockAlign, 32);
	buffer.writeUInt16LE(bitsPerSample, 34);
	buffer.write("data", 36, "ascii");
	buffer.writeUInt32LE(options.dataSizeOverride ?? pcmBytes, 40);
	if (pcmBytes > 0) buffer.fill(0x12, 44);
	return buffer;
}

test("detectAudioFormat identifies magic bytes and rejects disguised non-audio binaries", () => {
	assert.deepEqual(detectAudioFormat(buildWav()), { format: "wav", mimeType: "audio/wav" });
	assert.deepEqual(detectAudioFormat(Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00")), {
		format: "mp3",
		mimeType: "audio/mpeg",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00])), {
		format: "mp3",
		mimeType: "audio/mpeg",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02])), {
		format: "aac",
		mimeType: "audio/aac",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from("fLaC\x00\x00\x00\x22")), {
		format: "flac",
		mimeType: "audio/flac",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from("OggS\x00\x02\x00\x00\x00\x00vorbis")), {
		format: "ogg",
		mimeType: "audio/ogg",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from("OggS\x00\x02\x00\x00\x00\x00OpusHead")), {
		format: "opus",
		mimeType: "audio/opus",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from("FORM\x00\x00\x01\x00AIFF")), {
		format: "aiff",
		mimeType: "audio/aiff",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from("\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00")), {
		format: "m4a",
		mimeType: "audio/mp4",
	});
	assert.deepEqual(detectAudioFormat(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])), {
		format: "webm",
		mimeType: "audio/webm",
	});

	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
	assert.equal(detectAudioFormat(png, "fake.wav"), undefined);
	assert.equal(detectAudioFormat(Buffer.from("%PDF-1.7\n"), "fake.mp3"), undefined);
});

test("repairWavHeader and parseWavInfo handle streaming placeholder lengths and duration", () => {
	const unfinalized = buildWav({
		sampleRate: 16_000,
		pcmBytes: 64_000,
		riffSizeOverride: 0xffff_ffff,
		dataSizeOverride: 0xffff_ffff,
	});
	const repaired = repairWavHeader(unfinalized);
	assert.equal(repaired.readUInt32LE(4), unfinalized.length - 8);
	assert.equal(repaired.readUInt32LE(40), 64_000);
	const info = parseWavInfo(repaired);
	assert.equal(info?.sampleRate, 16_000);
	assert.equal(info?.channels, 1);
	assert.equal(info?.dataSize, 64_000);
	assert.equal(info?.durationSeconds, 2);
});

test("parseFlacDuration extracts duration from STREAMINFO metadata", () => {
	const flac = Buffer.alloc(42);
	flac.write("fLaC", 0, "ascii");
	flac[4] = 0x80; // last-metadata-block + STREAMINFO (0)
	flac[5] = 0x00;
	flac[6] = 0x00;
	flac[7] = 34;
	// sampleRate = 48_000 (0x0BB80), channels = 1, bps = 16, totalSamples = 144_000 (3.0s)
	const sampleRate = 48_000;
	const totalSamples = 144_000;
	flac[18] = (sampleRate >> 12) & 0xff;
	flac[19] = (sampleRate >> 4) & 0xff;
	flac[20] = ((sampleRate & 0x0f) << 4) | 0x00;
	flac.writeUInt32BE(totalSamples, 21);
	assert.equal(parseFlacDuration(flac), 3);
});

test("inspectAudioBuffer rejects empty files, zero-sample WAVs, and oversized files", () => {
	assert.throws(
		() => inspectAudioBuffer(Buffer.alloc(0)),
		(error: unknown) => error instanceof AudioError && error.code === "empty_audio",
	);
	assert.throws(
		() => inspectAudioBuffer(buildWav({ pcmBytes: 0 })),
		(error: unknown) => error instanceof AudioError && error.code === "empty_audio",
	);
	assert.throws(
		() => inspectAudioBuffer(buildWav({ pcmBytes: 2_048 }), { maxBytes: 1_024 }),
		(error: unknown) => error instanceof AudioError && error.code === "too_large",
	);
	const valid = inspectAudioBuffer(buildWav({ pcmBytes: 32_000 }), { maxBytes: 100_000 });
	assert.equal(valid.format, "wav");
	assert.equal(valid.durationSeconds, 1);
});
