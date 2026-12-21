import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, validateSettings } from "../src/settings.ts";

test("invalid settings fall back to defaults and clamp ranges", () => {
	assert.deepEqual(validateSettings(null), { ...DEFAULT_SETTINGS, extraModels: [] });
	assert.deepEqual(validateSettings([]), { ...DEFAULT_SETTINGS, extraModels: [] });
	assert.deepEqual(
		validateSettings({
			autoSend: "yes",
			maxSeconds: -10,
			warnSeconds: 9_999,
			maxMegabytes: 500,
			sampleRate: 2_000,
			keepClips: 1,
			device: "   ",
			defaultPrompt: "",
			extraModels: ["  ollama/*omni* ", "", 42, "ollama/*omni*"],
		}),
		{
			autoSend: false,
			maxSeconds: 300,
			warnSeconds: 300,
			maxMegabytes: 100,
			sampleRate: 8_000,
			keepClips: 5,
			device: null,
			defaultPrompt: DEFAULT_SETTINGS.defaultPrompt,
			extraModels: ["ollama/*omni*"],
		},
	);
	assert.equal(validateSettings({ maxSeconds: 30 }).warnSeconds, 30);
});

test("settings load and save round trip", async () => {
	const dir = await mkdtemp(join(tmpdir(), "voice-recorder-settings-"));
	const path = join(dir, "nested", "settings.json");
	assert.deepEqual(await loadSettings(path), { ...DEFAULT_SETTINGS, extraModels: [] });

	await saveSettings(path, {
		...DEFAULT_SETTINGS,
		autoSend: true,
		maxSeconds: 120,
		warnSeconds: 90,
		device: "MacBook Pro Microphone",
		extraModels: ["ollama/qwen2.5-omni"],
	});
	const loaded = await loadSettings(path);
	assert.equal(loaded.autoSend, true);
	assert.equal(loaded.maxSeconds, 120);
	assert.equal(loaded.warnSeconds, 90);
	assert.equal(loaded.device, "MacBook Pro Microphone");
	assert.deepEqual(loaded.extraModels, ["ollama/qwen2.5-omni"]);

	await writeFile(path, "{bad json", "utf8");
	assert.deepEqual(await loadSettings(path), { ...DEFAULT_SETTINGS, extraModels: [] });
});
