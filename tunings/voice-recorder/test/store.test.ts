import assert from "node:assert/strict";
import { mkdtemp, readdir, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	collectBranchClips,
	CUSTOM_ENTRY_TYPE,
	loadClipData,
	pruneStoredClips,
	saveAudioClip,
	validateStoredClipEntry,
} from "../src/store.ts";
import type { AudioClip } from "../src/types.ts";

test("saveAudioClip writes private clip files atomically and loadClipData reads base64", async () => {
	const dir = await mkdtemp(join(tmpdir(), "voice-recorder-store-"));
	const clipsDir = join(dir, "clips");
	const payload = Buffer.from("ID3-sample-audio-bytes");
	const clip = await saveAudioClip(
		clipsDir,
		{
			buffer: payload,
			format: "mp3",
			mimeType: "audio/mpeg",
			durationSeconds: 4.5,
		},
		"note.mp3",
		123_456,
	);
	assert.equal(clip.name, "note.mp3");
	assert.equal(clip.format, "mp3");
	assert.equal(clip.sizeBytes, payload.length);
	assert.equal(clip.durationSeconds, 4.5);

	if (process.platform !== "win32") {
		const metadata = await stat(clip.filePath);
		assert.equal(metadata.mode & 0o777, 0o600);
	}

	const loaded = await loadClipData(clip);
	assert.equal(loaded?.data, payload.toString("base64"));
	assert.deepEqual(await readdir(clipsDir), [`${clip.id}.mp3`]);
});

test("pruneStoredClips removes oldest excess clips while preserving protected branch clips", async () => {
	const dir = await mkdtemp(join(tmpdir(), "voice-recorder-prune-"));
	const created: AudioClip[] = [];
	for (let i = 0; i < 4; i++) {
		const clip = await saveAudioClip(
			dir,
			{ buffer: Buffer.from(`ID3-clip-${i}`), format: "mp3", mimeType: "audio/mpeg" },
			`clip-${i}.mp3`,
			1_000 + i,
		);
		const timestamp = new Date(10_000 + i * 5_000);
		await utimes(clip.filePath, timestamp, timestamp);
		created.push(clip);
	}

	// Protect the oldest clip (created[0]) and keep 2 total -> created[0] and created[3] survive.
	await pruneStoredClips(dir, 2, new Set([created[0].id]));
	const remaining = new Set(await readdir(dir));
	assert.equal(remaining.has(`${created[0].id}.mp3`), true);
	assert.equal(remaining.has(`${created[3].id}.mp3`), true);
	assert.equal(remaining.size, 2);
});

test("validateStoredClipEntry and collectBranchClips rebuild valid session branch clips", () => {
	assert.deepEqual(validateStoredClipEntry(null), []);
	assert.deepEqual(validateStoredClipEntry({ clips: [{ id: "bad!" }] }), []);

	const validClip: AudioClip = {
		id: "a1b2c3d4e5f6",
		name: "voice-1.wav",
		filePath: "/tmp/a1b2c3d4e5f6.wav",
		format: "wav",
		mimeType: "audio/wav",
		sizeBytes: 32_000,
		durationSeconds: 1,
		createdAt: 100,
	};
	const branch = [
		{ type: "message", role: "user", content: "hi" },
		{ type: "custom", customType: "other-extension", data: { clips: [validClip] } },
		{ type: "custom", customType: CUSTOM_ENTRY_TYPE, data: { clips: [validClip, { broken: true }] } },
	];
	const rebuilt = collectBranchClips(branch);
	assert.equal(rebuilt.size, 1);
	assert.deepEqual(rebuilt.get(validClip.id), validClip);
});
