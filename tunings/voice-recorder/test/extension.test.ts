import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { registerVoiceRecorder, WIDGET_KEY } from "../src/extension.ts";
import type { ModelDescriptor } from "../src/types.ts";

function sampleWavBuffer(pcmBytes = 32_000): Buffer {
	const buf = Buffer.alloc(44 + pcmBytes);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(36 + pcmBytes, 4);
	buf.write("WAVE", 8, "ascii");
	buf.write("fmt ", 12, "ascii");
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(16_000, 24);
	buf.writeUInt32LE(32_000, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36, "ascii");
	buf.writeUInt32LE(pcmBytes, 40);
	buf.fill(9, 44);
	return buf;
}

const geminiUltra: ModelDescriptor = {
	provider: "google-ai-ultra",
	id: "gemini-4-carbon",
	api: "google-interactions",
};

const claudeSonnet: ModelDescriptor = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
};

function createHarness(
	t: test.TestContext,
	options: { mode?: ExtensionContext["mode"]; hasUI?: boolean; model?: ModelDescriptor } = {},
) {
	const root = mkdtempSync(join(tmpdir(), "betterpi-voice-recorder-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const baseDir = join(root, "agent", "voice-recorder");
	const cwd = join(root, "project");
	mkdtempSync(join(root, "tmp-"));
	writeFileSync(join(root, "sample.wav"), sampleWavBuffer());

	let currentModel: ModelDescriptor | undefined = options.model ?? geminiUltra;
	let editorText = "";
	let widgetComponent: { render(width: number): string[]; invalidate(): void; dispose?(): void } | undefined;
	let commandHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	let shortcutHandler: ((ctx: ExtensionContext) => Promise<void> | void) | undefined;
	let markdownTransformer: ((md: string) => string) | undefined;
	let terminalInputHandler: ((data: string) => unknown) | undefined;
	let cancelCalls = 0;

	const events = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const notices: { message: string; type?: string }[] = [];
	const sentUserMessages: string[] = [];
	const branchEntries: { type: string; customType?: string; data?: unknown }[] = [];

	const mode = options.mode ?? "tui";
	const hasUI = options.hasUI ?? (mode === "tui" || mode === "rpc");

	const ctx = {
		get model() {
			return currentModel;
		},
		cwd: root,
		mode,
		hasUI,
		isIdle: () => true,
		sessionManager: {
			getBranch: () => branchEntries,
		},
		ui: {
			notify: (message: string, type?: string) => notices.push({ message, type }),
			getEditorText: () => editorText,
			setEditorText: (next: string) => {
				editorText = next;
			},
			onTerminalInput: (handler: (data: string) => unknown) => {
				terminalInputHandler = handler;
				return () => {
					if (terminalInputHandler === handler) terminalInputHandler = undefined;
				};
			},
			setWidget: (key: string, factory: any) => {
				assert.equal(key, WIDGET_KEY);
				if (!factory) {
					widgetComponent?.dispose?.();
					widgetComponent = undefined;
					return;
				}
				widgetComponent = factory(
					{ requestRender: () => {} },
					{ fg: (_color: string, text: string) => text },
				);
			},
		},
	} as unknown as ExtensionCommandContext;

	const pi = {
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) => {
			events.set(name, handler);
			return () => events.delete(name);
		},
		registerCommand: (name: string, def: { handler: typeof commandHandler }) => {
			assert.equal(name, "voice-recorder");
			commandHandler = def.handler;
		},
		registerShortcut: (_key: KeyId, def: { handler: typeof shortcutHandler }) => {
			shortcutHandler = def.handler;
		},
		registerMarkdownTransformer: (fn: (md: string) => string) => {
			markdownTransformer = fn;
		},
		appendEntry: (customType: string, data?: unknown) => {
			branchEntries.push({ type: "custom", customType, data });
		},
		sendUserMessage: (content: string) => {
			sentUserMessages.push(content);
		},
	} as unknown as ExtensionAPI;

	registerVoiceRecorder(pi, {
		getBaseDir: () => baseDir,
		shortcut: "ctrl+shift+r" as KeyId,
		visibleWidth: (text) => text.length,
		truncateToWidth: (text, width) => text.slice(0, width),
		detectRecorderBackend: () => "ffmpeg",
		startRecording: async () => ({
			backend: "ffmpeg",
			startedAt: Date.now() - 3_000,
			stop: async () => ({
				buffer: sampleWavBuffer(64_000),
				format: "wav",
				mimeType: "audio/wav",
				durationSeconds: 2,
			}),
			cancel: async () => {
				cancelCalls++;
			},
		}),
	});

	return {
		root,
		cwd,
		ctx,
		events,
		notices,
		sentUserMessages,
		branchEntries,
		getEditorText: () => editorText,
		setEditorText: (next: string) => {
			editorText = next;
		},
		setModel: (next: ModelDescriptor | undefined) => {
			currentModel = next;
		},
		renderWidget: (width = 80) => widgetComponent?.render(width),
		hasWidget: () => widgetComponent !== undefined,
		runCommand: async (args: string) => commandHandler!(args, ctx),
		pressShortcut: async () => shortcutHandler!(ctx),
		transformMarkdown: (md: string) => markdownTransformer!(md),
		sendTerminalKey: (data: string) => terminalInputHandler?.(data),
		getCancelCalls: () => cancelCalls,
	};
}

test("shortcut records, stages into editor, persists metadata, and injects audio payload", async (t) => {
	const h = createHarness(t);
	await h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);
	assert.equal(h.hasWidget(), false);

	// First press starts recording and installs above-editor widget.
	await h.pressShortcut();
	assert.equal(h.hasWidget(), true);
	assert.match(h.renderWidget()?.[0] ?? "", /● rec 0:0[34] \/ 5:00/);

	// Second press stops recording and stages [audio #1] into editor.
	await h.pressShortcut();
	assert.equal(h.getEditorText(), "[audio #1] ");
	assert.match(h.renderWidget()?.[0] ?? "", /♪ #1 voice-1\.wav \(0:02/);

	// User submits prompt with [audio #1]; widget clears once consumed.
	const inputResult = await h.events.get("input")!(
		{ type: "input", text: "[audio #1] Summarize what I said", source: "interactive" },
		h.ctx,
	);
	assert.equal(inputResult.action, "transform");
	assert.match(inputResult.text, /^\[Audio: voice-1\.wav · 0:02 #vr:[a-f0-9]+\] Summarize what I said$/);
	assert.equal(
		h.transformMarkdown(inputResult.text),
		"[Audio: voice-1.wav · 0:02] Summarize what I said",
	);
	assert.equal(h.hasWidget(), false);

	// before_agent_start persists lightweight clip metadata into the session branch.
	await h.events.get("before_agent_start")!({ type: "before_agent_start" }, h.ctx);
	assert.equal(h.branchEntries.length, 1);

	// before_provider_request injects Google Interactions audio content block.
	const rewritten = await h.events.get("before_provider_request")!(
		{
			type: "before_provider_request",
			payload: {
				model: "gemini-4-carbon",
				input: [{ type: "user_input", content: [{ type: "text", text: inputResult.text }] }],
			},
		},
		h.ctx,
	);
	assert.equal(rewritten.input[0].content.length, 2);
	assert.equal(rewritten.input[0].content[0].text, "[Audio: voice-1.wav · 0:02] Summarize what I said");
	assert.equal(rewritten.input[0].content[1].type, "audio");
	assert.equal(rewritten.input[0].content[1].mime_type, "audio/wav");

	await h.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, h.ctx);
});

test("unsupported model blocks interactive audio submit without losing draft and downgrades history later", async (t) => {
	const h = createHarness(t, { model: claudeSonnet });
	await h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);

	await h.runCommand("attach sample.wav");
	assert.equal(h.getEditorText(), "[audio #1] ");
	assert.match(h.renderWidget()?.[0] ?? "", /claude-sonnet-4-5 does not support audio/);

	// Submitting while still on Claude warns and restores the editor text.
	h.setEditorText("");
	const blocked = await h.events.get("input")!(
		{ type: "input", text: "[audio #1] Explain this", source: "interactive" },
		h.ctx,
	);
	assert.deepEqual(blocked, { action: "handled" });
	assert.equal(h.getEditorText(), "[audio #1] Explain this");

	// Switching to Gemini updates widget and allows submission.
	h.setModel(geminiUltra);
	await h.events.get("model_select")!({ type: "model_select", model: geminiUltra }, h.ctx);
	const accepted = await h.events.get("input")!(
		{ type: "input", text: "[audio #1] Explain this", source: "interactive" },
		h.ctx,
	);
	assert.equal(accepted.action, "transform");
	await h.events.get("before_agent_start")!({ type: "before_agent_start" }, h.ctx);

	// Switching back to Claude on a later turn downgrades the historical audio marker cleanly.
	h.setModel(claudeSonnet);
	const downgraded = await h.events.get("before_provider_request")!(
		{
			type: "before_provider_request",
			payload: {
				model: "claude-sonnet-4-5",
				messages: [{ role: "user", content: [{ type: "text", text: accepted.text }] }],
			},
		},
		h.ctx,
	);
	assert.match(downgraded.messages[0].content[0].text, /Audio omitted: sample\.wav/);
});

test("print mode attaches @file audio without UI widgets or timers, and shutdown cancels active recording", async (t) => {
	const printH = createHarness(t, { mode: "print", hasUI: false });
	await printH.events.get("session_start")!({ type: "session_start", reason: "startup" }, printH.ctx);

	const transformed = await printH.events.get("input")!(
		{ type: "input", text: "Transcribe @sample.wav", source: "interactive" },
		printH.ctx,
	);
	assert.equal(transformed.action, "transform");
	assert.equal(printH.hasWidget(), false);

	const tuiH = createHarness(t);
	await tuiH.events.get("session_start")!({ type: "session_start", reason: "startup" }, tuiH.ctx);
	await tuiH.runCommand("record");
	assert.equal(tuiH.hasWidget(), true);

	// Idempotent session_shutdown cancels recording and clears widget.
	await tuiH.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, tuiH.ctx);
	await tuiH.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, tuiH.ctx);
	assert.equal(tuiH.getCancelCalls(), 1);
	assert.equal(tuiH.hasWidget(), false);
});

test("command auto-send, send <file>, clear, and status work end to end", async (t) => {
	const h = createHarness(t);
	await h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);

	await h.runCommand("status");
	assert.match(h.notices.at(-1)?.message ?? "", /Audio input: supported/);

	await h.runCommand("send sample.wav Summarize in one line");
	assert.equal(h.sentUserMessages.length, 1);
	assert.match(h.sentUserMessages[0], /Summarize in one line/);

	await h.runCommand("auto-send on");
	await h.pressShortcut();
	await h.pressShortcut();
	assert.equal(h.sentUserMessages.length, 2);

	await h.runCommand("auto-send off");
	await h.runCommand("attach sample.wav");
	assert.equal(h.getEditorText(), "[audio #1] ");

	// Typing `/voice-recorder clear` after `[audio #1] ` still dispatches the command instead of prompting the LLM.
	const clearViaPrompt = await h.events.get("input")!(
		{ type: "input", text: "[audio #1] /voice-recorder clear", source: "interactive" },
		h.ctx,
	);
	assert.deepEqual(clearViaPrompt, { action: "handled" });
	assert.equal(h.hasWidget(), false);
	assert.match(h.notices.at(-1)?.message ?? "", /cleared 1 staged clip/);

	// Clearing `[audio #1] ` from the editor with Ctrl+C reconciles and hides the widget automatically.
	await h.runCommand("attach sample.wav");
	assert.equal(h.hasWidget(), true);
	h.setEditorText("");
	h.sendTerminalKey("\x03");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(h.hasWidget(), false);
});
