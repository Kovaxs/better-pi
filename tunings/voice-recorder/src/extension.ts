import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { inspectAudioBuffer, isAudioPath } from "./audio.ts";
import { formatClipMeta, formatWidgetLine, type WidgetState } from "./format.ts";
import {
	appendTokenToDraft,
	formatStagedToken,
	formatTranscriptMarker,
	hasTranscriptMarkers,
	parseCommandPathArg,
	parsePromptAudioReferences,
	removeStagedTokensFromDraft,
	replacePromptReferences,
	stripMarkerIdsForDisplay,
	type PromptAudioReference,
} from "./markers.ts";
import {
	adapterFor,
	downgradePayloadMarkers,
	extractPayloadMarkerIds,
	supportedFormatsFor,
	supportsAudio,
	transformProviderPayload,
} from "./providers/index.ts";
import {
	detectRecorderBackend,
	startRecording,
	transcodeAudioToWav,
	type ActiveRecording,
} from "./recorder.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings.ts";
import {
	collectBranchClips,
	CUSTOM_ENTRY_TYPE,
	loadClipData,
	pruneStoredClips,
	saveAudioClip,
} from "./store.ts";
import {
	AudioError,
	type AudioClip,
	type LoadedAudioClip,
	type ModelDescriptor,
	type Settings,
	type StagedClip,
} from "./types.ts";

export const WIDGET_KEY = "voice-recorder";
export const SHORTCUT_LABEL = "ctrl+shift+r";

const completionValues = [
	"",
	"status",
	"record",
	"stop",
	"cancel",
	"attach ",
	"send",
	"clear",
	"auto-send on",
	"auto-send off",
];

export interface VoiceRecorderHost {
	getBaseDir: () => string;
	shortcut: KeyId;
	visibleWidth: (text: string) => number;
	truncateToWidth: (text: string, width: number) => string;
	startRecording?: typeof startRecording;
	transcodeAudioToWav?: typeof transcodeAudioToWav;
	detectRecorderBackend?: typeof detectRecorderBackend;
}

function describeModel(ctx: ExtensionContext): ModelDescriptor | undefined {
	if (!ctx.model) return undefined;
	return {
		id: ctx.model.id,
		api: ctx.model.api,
		provider: ctx.model.provider,
		name: ctx.model.name,
	};
}

function modelLabel(ctx: ExtensionContext): string {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
}

function expandHomePath(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return join(homedir(), rawPath.slice(2));
	}
	return rawPath;
}

async function resolveLocalFile(rawPath: string, cwd: string): Promise<string> {
	const expanded = expandHomePath(rawPath.trim());
	const primary = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	const candidates = [primary];
	// macOS timestamps in Finder / Voice Memos often use U+202F narrow no-break space before AM/PM.
	if (primary.includes(" ")) {
		candidates.push(primary.replace(/ (AM|PM)\b/g, "\u202f$1"));
	}
	for (const candidate of candidates) {
		const metadata = await stat(candidate).catch(() => undefined);
		if (metadata?.isFile()) return candidate;
	}
	throw new AudioError(`Audio file not found: ${rawPath}`, "file_missing");
}

function wavNameFor(originalName: string): string {
	const ext = extname(originalName);
	return ext ? `${originalName.slice(0, -ext.length)}.wav` : `${originalName}.wav`;
}

export function registerVoiceRecorder(pi: ExtensionAPI, host: VoiceRecorderHost): void {
	const runStartRecording = host.startRecording ?? startRecording;
	const runTranscode = host.transcodeAudioToWav ?? transcodeAudioToWav;
	const runDetectBackend = host.detectRecorderBackend ?? detectRecorderBackend;

	let settings: Settings = { ...DEFAULT_SETTINGS, extraModels: [] };
	let settingsPath = "";
	let clipsDir = "";
	let sessionContext: ExtensionContext | undefined;
	let activeRecording: ActiveRecording | undefined;
	let recordingTimer: ReturnType<typeof setInterval> | undefined;
	let transitioning = false;
	let stopping = false;
	let recordingSerial = 0;
	let nextStageIndex = 0;
	let widgetInstalled = false;
	let widgetVersion = 0;
	let invalidateWidget: (() => void) | undefined;
	let requestRender: (() => void) | undefined;
	let unsubscribeTerminalInput: (() => void) | undefined;
	let lastError: string | undefined;
	const stagedClips: StagedClip[] = [];
	const sessionClips = new Map<string, AudioClip>();
	const pendingPersistClips: AudioClip[] = [];

	function ensurePaths(): void {
		if (settingsPath && clipsDir) return;
		const baseDir = host.getBaseDir();
		settingsPath = join(baseDir, "settings.json");
		clipsDir = join(baseDir, "clips");
	}

	function maxAudioBytes(): number {
		return settings.maxMegabytes * 1024 * 1024;
	}

	function currentWidgetState(ctx: ExtensionContext | undefined): WidgetState {
		if (activeRecording) {
			const elapsedSeconds = Math.max(0, Math.floor((Date.now() - activeRecording.startedAt) / 1_000));
			return { kind: "recording", elapsedSeconds, shortcut: SHORTCUT_LABEL };
		}
		if (stagedClips.length > 0) {
			const model = ctx ? describeModel(ctx) : undefined;
			return {
				kind: "staged",
				clips: stagedClips,
				modelSupported: supportsAudio(model, settings.extraModels),
				modelLabel: ctx?.model?.id,
			};
		}
		return { kind: "idle" };
	}

	function stopRecordingTimer(): void {
		if (recordingTimer) clearInterval(recordingTimer);
		recordingTimer = undefined;
	}

	function clearWidget(ctx: ExtensionContext | undefined): void {
		if (ctx?.mode === "tui" && widgetInstalled) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
		widgetInstalled = false;
		invalidateWidget = undefined;
		requestRender = undefined;
	}

	function installWidget(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui" || widgetInstalled) return;
		widgetInstalled = true;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			let cachedWidth: number | undefined;
			let cachedVersion: number | undefined;
			let cachedLines: string[] = [];
			const invalidate = () => {
				cachedWidth = undefined;
				cachedVersion = undefined;
			};
			const request = () => tui.requestRender();
			invalidateWidget = invalidate;
			requestRender = request;
			return {
				invalidate,
				render(width: number): string[] {
					if (cachedWidth === width && cachedVersion === widgetVersion) return cachedLines;
					const line = formatWidgetLine(currentWidgetState(sessionContext ?? ctx), width, settings, {
						style: (text, level) => theme.fg(level === "normal" ? "text" : level, text),
						visibleWidth: host.visibleWidth,
						truncateToWidth: host.truncateToWidth,
					});
					cachedWidth = width;
					cachedVersion = widgetVersion;
					cachedLines = line ? [line] : [];
					return cachedLines;
				},
				dispose() {
					if (invalidateWidget === invalidate) invalidateWidget = undefined;
					if (requestRender === request) requestRender = undefined;
				},
			};
		}, { placement: "aboveEditor" });
	}

	function syncWidget(ctx = sessionContext): void {
		if (!ctx || ctx.mode !== "tui") return;
		if (!activeRecording && stagedClips.length === 0) {
			clearWidget(ctx);
			return;
		}
		installWidget(ctx);
		widgetVersion++;
		invalidateWidget?.();
		requestRender?.();
	}

	function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	}

	function recordError(error: unknown, fallback: string): string {
		const message = error instanceof AudioError
			? error.message
			: error instanceof Error && error.message
				? error.message
				: fallback;
		lastError = message;
		return message;
	}

	function queuePersistClips(clips: readonly AudioClip[]): void {
		for (const clip of clips) {
			sessionClips.set(clip.id, clip);
			if (!pendingPersistClips.some((existing) => existing.id === clip.id)) {
				pendingPersistClips.push(clip);
			}
		}
	}

	function flushPendingClips(): void {
		if (pendingPersistClips.length === 0) return;
		const clips = pendingPersistClips.splice(0, pendingPersistClips.length);
		pi.appendEntry(CUSTOM_ENTRY_TYPE, { clips });
	}

	function stageClip(clip: AudioClip, ctx: ExtensionContext): StagedClip {
		if (stagedClips.length === 0) nextStageIndex = 0;
		const staged: StagedClip = { index: ++nextStageIndex, clip };
		stagedClips.push(staged);
		sessionClips.set(clip.id, clip);
		if (ctx.mode === "tui") {
			const nextDraft = appendTokenToDraft(ctx.ui.getEditorText(), formatStagedToken(staged.index));
			ctx.ui.setEditorText(nextDraft);
		}
		syncWidget(ctx);
		return staged;
	}

	function clearStagedClips(ctx: ExtensionContext): number {
		const count = stagedClips.length;
		stagedClips.length = 0;
		nextStageIndex = 0;
		if (ctx.mode === "tui") {
			const current = ctx.ui.getEditorText();
			const stripped = removeStagedTokensFromDraft(current);
			if (stripped !== current.trim()) {
				ctx.ui.setEditorText(stripped);
			}
		}
		syncWidget(ctx);
		return count;
	}

	async function prepareClipFromFile(rawPath: string, ctx: ExtensionContext): Promise<AudioClip> {
		ensurePaths();
		const resolvedPath = await resolveLocalFile(rawPath, ctx.cwd);
		let raw: Buffer;
		try {
			raw = await readFile(resolvedPath);
		} catch (error) {
			throw new AudioError(`Could not read audio file: ${basename(resolvedPath)}`, "file_missing", error);
		}
		let inspected = inspectAudioBuffer(raw, {
			fileName: basename(resolvedPath),
			maxBytes: maxAudioBytes(),
		});
		let clipName = basename(resolvedPath);
		const model = describeModel(ctx);
		if (supportsAudio(model, settings.extraModels)) {
			const accepted = supportedFormatsFor(model, settings.extraModels);
			if (accepted.length > 0 && !accepted.includes(inspected.format)) {
				inspected = await runTranscode({
					inputPath: resolvedPath,
					tempDir: clipsDir,
					sampleRate: settings.sampleRate,
					maxBytes: maxAudioBytes(),
				});
				clipName = wavNameFor(clipName);
			}
		}
		const clip = await saveAudioClip(clipsDir, inspected, clipName);
		sessionClips.set(clip.id, clip);
		lastError = undefined;
		return clip;
	}

	function sendClipsNow(clips: readonly AudioClip[], promptText: string, ctx: ExtensionContext): boolean {
		const model = describeModel(ctx);
		if (!supportsAudio(model, settings.extraModels)) {
			lastError = `${modelLabel(ctx)} does not support audio input`;
			notify(ctx, `voice-recorder: ${lastError}`, "warning");
			return false;
		}
		queuePersistClips(clips);
		const markers = clips.map((clip) => formatTranscriptMarker(clip)).join(" ");
		const trimmedPrompt = promptText.trim();
		const content = trimmedPrompt ? `${markers}\n${trimmedPrompt}` : markers;
		pi.sendUserMessage(content, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		lastError = undefined;
		return true;
	}

	async function startVoiceRecording(ctx: ExtensionContext): Promise<void> {
		ensurePaths();
		if (transitioning || stopping) return;
		if (activeRecording) {
			notify(ctx, "voice-recorder is already recording", "info");
			return;
		}
		sessionContext = ctx;
		transitioning = true;
		try {
			const recording = await runStartRecording({
				tempDir: clipsDir,
				sampleRate: settings.sampleRate,
				device: settings.device,
				onUnexpectedExit: (error) => {
					if (activeRecording !== recording) return;
					activeRecording = undefined;
					stopRecordingTimer();
					const message = recordError(error, "Microphone recording stopped unexpectedly");
					syncWidget(sessionContext ?? ctx);
					notify(sessionContext ?? ctx, `voice-recorder: ${message}`, "error");
				},
			});
			if (stopping) {
				await recording.cancel();
				return;
			}
			activeRecording = recording;
			lastError = undefined;
			stopRecordingTimer();
			recordingTimer = setInterval(() => {
				if (!activeRecording || stopping) return;
				const elapsed = (Date.now() - activeRecording.startedAt) / 1_000;
				if (elapsed >= settings.maxSeconds) {
					void stopVoiceRecording(sessionContext ?? ctx, true);
					return;
				}
				syncWidget();
			}, 1_000);
			syncWidget(ctx);
			if (ctx.mode !== "tui") {
				notify(ctx, `voice-recorder: recording started (${recording.backend})`, "info");
			}
		} catch (error) {
			const message = recordError(error, "Could not start microphone recording");
			notify(ctx, `voice-recorder: ${message}`, "error");
		} finally {
			transitioning = false;
		}
	}

	async function stopVoiceRecording(ctx: ExtensionContext, reachedLimit = false): Promise<AudioClip | undefined> {
		ensurePaths();
		if (transitioning || !activeRecording) return undefined;
		sessionContext = ctx;
		transitioning = true;
		const recording = activeRecording;
		activeRecording = undefined;
		stopRecordingTimer();
		syncWidget(ctx);
		try {
			const inspected = await recording.stop(maxAudioBytes());
			if (stopping) return undefined;
			const name = `voice-${++recordingSerial}.wav`;
			const clip = await saveAudioClip(clipsDir, inspected, name);
			sessionClips.set(clip.id, clip);
			lastError = undefined;

			if (settings.autoSend) {
				const draft = ctx.mode === "tui" ? removeStagedTokensFromDraft(ctx.ui.getEditorText()) : "";
				const allClips = [...stagedClips.map((entry) => entry.clip), clip];
				if (sendClipsNow(allClips, draft, ctx)) {
					stagedClips.length = 0;
					nextStageIndex = 0;
					if (ctx.mode === "tui") ctx.ui.setEditorText("");
					syncWidget(ctx);
					return clip;
				}
			}

			const staged = stageClip(clip, ctx);
			const note = reachedLimit
				? `voice-recorder: reached ${settings.maxSeconds}s limit; staged #${staged.index} (${formatClipMeta(clip)})`
				: `voice-recorder: recorded #${staged.index} (${formatClipMeta(clip)})`;
			if (reachedLimit || ctx.mode !== "tui") notify(ctx, note, "info");
			return clip;
		} catch (error) {
			const message = recordError(error, "Recording failed");
			syncWidget(ctx);
			notify(ctx, `voice-recorder: ${message}`, "error");
			return undefined;
		} finally {
			transitioning = false;
		}
	}

	async function cancelVoiceRecording(ctx: ExtensionContext): Promise<void> {
		if (!activeRecording) {
			notify(ctx, "voice-recorder: no active recording", "info");
			return;
		}
		const recording = activeRecording;
		activeRecording = undefined;
		stopRecordingTimer();
		syncWidget(ctx);
		await recording.cancel();
		notify(ctx, "voice-recorder: recording cancelled", "info");
	}

	async function toggleVoiceRecording(ctx: ExtensionContext): Promise<void> {
		if (activeRecording) {
			await stopVoiceRecording(ctx);
		} else {
			await startVoiceRecording(ctx);
		}
	}

	function statusText(ctx: ExtensionContext): string {
		const model = describeModel(ctx);
		const adapter = adapterFor(model?.api);
		const supported = supportsAudio(model, settings.extraModels);
		const formats = supportedFormatsFor(model, settings.extraModels);
		const backend = runDetectBackend(process.platform, undefined, settings.device);
		const lines = [
			`voice-recorder: ${modelLabel(ctx)}${model ? ` (${model.api})` : ""}`,
			supported
				? `Audio input: supported via ${adapter?.label ?? model?.api} (${formats.join(", ")})`
				: "Audio input: unsupported for the active model",
			`Recorder: ${backend ?? "unavailable (install ffmpeg or sox)"}${settings.device ? ` · device ${settings.device}` : ""}`,
			`Mode: ${settings.autoSend ? "auto-send on stop" : "stage above prompt"} · max ${settings.maxSeconds}s / ${settings.maxMegabytes} MB`,
		];
		if (activeRecording) {
			const elapsed = Math.max(0, Math.floor((Date.now() - activeRecording.startedAt) / 1_000));
			lines.push(`Active recording: ${elapsed}s (${activeRecording.backend})`);
		}
		if (stagedClips.length > 0) {
			lines.push(
				`Staged clips: ${stagedClips.map((entry) => `#${entry.index} ${entry.clip.name} (${formatClipMeta(entry.clip, true)})`).join(", ")}`,
			);
		}
		if (lastError) lines.push(`Last error: ${lastError}`);
		return lines.join("\n");
	}

	async function setAutoSend(enabled: boolean, ctx: ExtensionContext): Promise<void> {
		ensurePaths();
		settings = { ...settings, autoSend: enabled };
		await saveSettings(settingsPath, settings);
		notify(ctx, `voice-recorder auto-send: ${enabled ? "on" : "off"}`, "info");
	}

	function isEditorDeleteInput(data: string): boolean {
		return (
			data === "\x03" || // Ctrl+C
			data === "\x7f" || // Backspace
			data === "\x08" || // Ctrl+H / Backspace
			data === "\x15" || // Ctrl+U
			data === "\x17" || // Ctrl+W
			data === "\x0b" || // Ctrl+K
			data === "\x1b[3~" || // Delete
			/\x1b\[(?:99;5|127(?:;\d+)?|8(?:;\d+)?)u/.test(data) // Kitty Ctrl+C / Backspace
		);
	}

	function reconcileStagedWithEditor(ctx: ExtensionContext): void {
		if (stopping || activeRecording || transitioning || stagedClips.length === 0 || ctx.mode !== "tui") return;
		const presentIndices = new Set(
			parsePromptAudioReferences(ctx.ui.getEditorText())
				.filter((ref): ref is Extract<PromptAudioReference, { kind: "staged" }> => ref.kind === "staged")
				.map((ref) => ref.index),
		);
		if (presentIndices.size === stagedClips.length) return;
		for (let i = stagedClips.length - 1; i >= 0; i--) {
			if (!presentIndices.has(stagedClips[i].index)) {
				stagedClips.splice(i, 1);
			}
		}
		if (stagedClips.length === 0) nextStageIndex = 0;
		syncWidget(ctx);
	}

	async function handleVoiceCommand(args: string, ctx: ExtensionContext): Promise<void> {
		sessionContext = ctx;
		const trimmed = args.trim();
		const lower = trimmed.toLowerCase();

		if (lower === "" || lower === "status") {
			notify(ctx, statusText(ctx), "info");
			return;
		}
		if (lower === "record" || lower === "start") {
			await startVoiceRecording(ctx);
			return;
		}
		if (lower === "stop") {
			if (!activeRecording) {
				notify(ctx, "voice-recorder: no active recording", "info");
				return;
			}
			await stopVoiceRecording(ctx);
			return;
		}
		if (lower === "cancel") {
			await cancelVoiceRecording(ctx);
			return;
		}
		if (lower === "clear") {
			if (activeRecording) {
				await cancelVoiceRecording(ctx);
			}
			const cleared = clearStagedClips(ctx);
			notify(ctx, cleared > 0 ? `voice-recorder: cleared ${cleared} staged clip${cleared === 1 ? "" : "s"}` : "voice-recorder: nothing staged", "info");
			return;
		}
		if (lower === "auto-send" || lower === "auto-send on" || lower === "auto-send off") {
			const enabled = lower === "auto-send" ? !settings.autoSend : lower.endsWith("on");
			await setAutoSend(enabled, ctx);
			return;
		}
		if (lower === "attach" || lower.startsWith("attach ")) {
			const parsed = parseCommandPathArg(trimmed.slice("attach".length));
			if (!parsed || parsed.rest !== "") {
				notify(ctx, "Usage: /voice-recorder attach <audio-file>", "warning");
				return;
			}
			try {
				const clip = await prepareClipFromFile(parsed.path, ctx);
				const staged = stageClip(clip, ctx);
				notify(ctx, `voice-recorder: staged #${staged.index} ${clip.name} (${formatClipMeta(clip, true)})`, "info");
			} catch (error) {
				notify(ctx, `voice-recorder: ${recordError(error, "Could not attach audio file")}`, "error");
			}
			return;
		}
		if (lower === "send" || lower.startsWith("send ")) {
			const restArgs = trimmed.slice("send".length).trim();
			if (activeRecording) {
				const recorded = await stopVoiceRecording(ctx);
				if (!recorded) return;
				if (settings.autoSend) return;
			}

			const parsedPath = parseCommandPathArg(restArgs);
			if (parsedPath && isAudioPath(parsedPath.path)) {
				try {
					const clip = await prepareClipFromFile(parsedPath.path, ctx);
					sendClipsNow([clip], parsedPath.rest, ctx);
				} catch (error) {
					notify(ctx, `voice-recorder: ${recordError(error, "Could not send audio file")}`, "error");
				}
				return;
			}

			if (stagedClips.length === 0) {
				notify(ctx, "Usage: /voice-recorder send [<audio-file>] [prompt] (or stage a recording first)", "warning");
				return;
			}

			const editorDraft = ctx.mode === "tui" ? removeStagedTokensFromDraft(ctx.ui.getEditorText()) : "";
			const promptText = restArgs || editorDraft;
			const clips = stagedClips.map((entry) => entry.clip);
			if (sendClipsNow(clips, promptText, ctx)) {
				clearStagedClips(ctx);
				if (ctx.mode === "tui" && !restArgs) ctx.ui.setEditorText("");
			}
			return;
		}

		notify(
			ctx,
			"Usage: /voice-recorder [status|record|stop|cancel|attach <file>|send [file] [prompt]|clear|auto-send on|off]",
			"warning",
		);
	}

	pi.registerMarkdownTransformer(
		(markdown) => (hasTranscriptMarkers(markdown) ? stripMarkerIdsForDisplay(markdown) : markdown),
		{ messageTypes: ["user"] },
	);

	pi.registerShortcut(host.shortcut, {
		description: "Start or stop voice recording",
		handler: async (ctx) => {
			await toggleVoiceRecording(ctx);
		},
	});

	pi.registerCommand("voice-recorder", {
		description: "Record voice or attach audio files for audio-capable models",
		getArgumentCompletions: (prefix) => completionValues
			.filter((value) => value.startsWith(prefix.trimStart()))
			.map((value) => ({ value, label: value.trim() || "status" })),
		handler: async (args, ctx) => {
			await handleVoiceCommand(args, ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		stopping = false;
		stopRecordingTimer();
		unsubscribeTerminalInput?.();
		unsubscribeTerminalInput = undefined;
		if (activeRecording) {
			const previous = activeRecording;
			activeRecording = undefined;
			await previous.cancel();
		}
		stagedClips.length = 0;
		pendingPersistClips.length = 0;
		sessionClips.clear();
		recordingSerial = 0;
		nextStageIndex = 0;
		lastError = undefined;
		widgetInstalled = false;
		invalidateWidget = undefined;
		requestRender = undefined;
		sessionContext = ctx;

		const baseDir = host.getBaseDir();
		settingsPath = join(baseDir, "settings.json");
		clipsDir = join(baseDir, "clips");
		settings = await loadSettings(settingsPath);
		if (stopping) return;

		if (ctx.mode === "tui" && typeof ctx.ui.onTerminalInput === "function") {
			unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
				if (stagedClips.length > 0 && !activeRecording && isEditorDeleteInput(data)) {
					setImmediate(() => reconcileStagedWithEditor(ctx));
				}
				return undefined;
			});
		}

		for (const [id, clip] of collectBranchClips(ctx.sessionManager.getBranch())) {
			sessionClips.set(id, clip);
		}
		void pruneStoredClips(clipsDir, settings.keepClips, new Set(sessionClips.keys())).catch(() => {});
		syncWidget(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		sessionContext = ctx;
		sessionClips.clear();
		for (const [id, clip] of collectBranchClips(ctx.sessionManager.getBranch())) {
			sessionClips.set(id, clip);
		}
		for (const staged of stagedClips) {
			sessionClips.set(staged.clip.id, staged.clip);
		}
	});

	pi.on("model_select", async (_event, ctx) => {
		sessionContext = ctx;
		syncWidget(ctx);
	});

	pi.on("input", async (event, ctx) => {
		sessionContext = ctx;
		if (event.source === "extension" && hasTranscriptMarkers(event.text)) {
			return { action: "continue" };
		}

		const references = parsePromptAudioReferences(event.text);
		if (references.length === 0) {
			if (ctx.mode !== "tui" && stagedClips.length > 0 && event.source !== "extension") {
				const model = describeModel(ctx);
				if (!supportsAudio(model, settings.extraModels)) {
					lastError = `${modelLabel(ctx)} does not support audio input`;
					notify(ctx, `voice-recorder: ${lastError}`, "warning");
					if (ctx.hasUI) return { action: "handled" };
				}
				const clips = stagedClips.splice(0, stagedClips.length).map((entry) => entry.clip);
				nextStageIndex = 0;
				queuePersistClips(clips);
				const markers = clips.map((clip) => formatTranscriptMarker(clip)).join(" ");
				const trimmed = event.text.trim();
				return { action: "transform", text: trimmed ? `${markers}\n${trimmed}` : markers };
			}
			if (ctx.mode === "tui" && event.source === "interactive" && stagedClips.length > 0) {
				const draftRefs = parsePromptAudioReferences(ctx.ui.getEditorText());
				if (!draftRefs.some((ref) => ref.kind === "staged")) {
					stagedClips.length = 0;
					nextStageIndex = 0;
					syncWidget(ctx);
				}
			}
			return { action: "continue" };
		}

		if (references.some((ref) => ref.kind === "staged")) {
			const withoutStaged = removeStagedTokensFromDraft(event.text);
			if (/^\/voice-recorder(?:\s|$)/i.test(withoutStaged)) {
				await handleVoiceCommand(withoutStaged.slice("/voice-recorder".length), ctx);
				return { action: "handled" };
			}
		}

		const model = describeModel(ctx);
		const modelSupported = supportsAudio(model, settings.extraModels);
		if (!modelSupported && ctx.hasUI) {
			lastError = `${modelLabel(ctx)} does not support audio input`;
			notify(
				ctx,
				`voice-recorder: ${lastError}; switch to an audio-capable model or run /voice-recorder clear`,
				"warning",
			);
			if (ctx.mode === "tui" && event.source === "interactive") {
				ctx.ui.setEditorText(event.text);
			}
			return { action: "handled" };
		}

		const replacements = new Map<PromptAudioReference, string>();
		const resolvedClips: AudioClip[] = [];
		const consumedStageIndices = new Set<number>();

		for (const reference of references) {
			if (reference.kind === "staged") {
				const staged = stagedClips.find((entry) => entry.index === reference.index);
				if (!staged) continue;
				replacements.set(reference, formatTranscriptMarker(staged.clip));
				resolvedClips.push(staged.clip);
				consumedStageIndices.add(staged.index);
				continue;
			}
			try {
				const clip = await prepareClipFromFile(reference.path, ctx);
				replacements.set(reference, formatTranscriptMarker(clip));
				resolvedClips.push(clip);
			} catch (error) {
				const message = recordError(error, `Could not attach ${reference.path}`);
				if (ctx.hasUI) {
					notify(ctx, `voice-recorder: ${message}`, "error");
					if (ctx.mode === "tui" && event.source === "interactive") {
						ctx.ui.setEditorText(event.text);
					}
					return { action: "handled" };
				}
			}
		}

		if (replacements.size === 0) {
			return { action: "continue" };
		}

		if (consumedStageIndices.size > 0) {
			for (let i = stagedClips.length - 1; i >= 0; i--) {
				if (consumedStageIndices.has(stagedClips[i].index)) {
					stagedClips.splice(i, 1);
				}
			}
			if (stagedClips.length === 0) nextStageIndex = 0;
			syncWidget(ctx);
		}

		queuePersistClips(resolvedClips);
		lastError = undefined;
		return {
			action: "transform",
			text: replacePromptReferences(event.text, replacements),
		};
	});

	pi.on("before_agent_start", async () => {
		flushPendingClips();
	});

	pi.on("before_provider_request", async (event, ctx) => {
		ensurePaths();
		const ids = extractPayloadMarkerIds(event.payload);
		if (ids.length === 0) return undefined;

		const model = describeModel(ctx);
		if (!supportsAudio(model, settings.extraModels)) {
			return downgradePayloadMarkers(event.payload);
		}

		const acceptedFormats = supportedFormatsFor(model, settings.extraModels);
		const loaded = new Map<string, LoadedAudioClip>();
		for (const id of ids) {
			const clip = sessionClips.get(id);
			if (!clip) continue;
			if (acceptedFormats.length > 0 && !acceptedFormats.includes(clip.format)) {
				try {
					const converted = await runTranscode({
						inputPath: clip.filePath,
						tempDir: clipsDir,
						sampleRate: settings.sampleRate,
						maxBytes: maxAudioBytes(),
					});
					loaded.set(id, {
						...clip,
						format: "wav",
						mimeType: "audio/wav",
						sizeBytes: converted.buffer.length,
						data: converted.buffer.toString("base64"),
					});
				} catch (error) {
					recordError(error, `Could not convert ${clip.name} for ${modelLabel(ctx)}`);
				}
				continue;
			}
			const clipData = await loadClipData(clip);
			if (clipData) loaded.set(id, clipData);
		}

		return transformProviderPayload(event.payload, model, (id) => loaded.get(id), {
			defaultPrompt: settings.defaultPrompt,
			extraModels: settings.extraModels,
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopping = true;
		stopRecordingTimer();
		unsubscribeTerminalInput?.();
		unsubscribeTerminalInput = undefined;
		const recording = activeRecording;
		activeRecording = undefined;
		if (recording) {
			void recording.cancel();
		}
		stagedClips.length = 0;
		pendingPersistClips.length = 0;
		sessionContext = undefined;
		clearWidget(ctx);
	});
}
