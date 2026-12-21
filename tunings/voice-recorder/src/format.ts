import type { AudioClip, Settings, StagedClip } from "./types.ts";

export type StyleLevel = "normal" | "dim" | "warning" | "error";

type Style = (text: string, level: StyleLevel) => string;

export interface FormatOptions {
	style?: Style;
	visibleWidth?: (text: string) => number;
	truncateToWidth?: (text: string, width: number) => string;
}

export type WidgetState =
	| { kind: "idle" }
	| { kind: "recording"; elapsedSeconds: number; shortcut?: string }
	| { kind: "staged"; clips: readonly StagedClip[]; modelSupported: boolean; modelLabel?: string };

export function formatClipDuration(seconds: number | undefined): string | undefined {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined;
	const total = Math.max(0, Math.round(seconds));
	const hours = Math.floor(total / 3_600);
	const minutes = Math.floor((total % 3_600) / 60);
	const secs = String(total % 60).padStart(2, "0");
	if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${secs}`;
	return `${minutes}:${secs}`;
}

export function formatByteSize(bytes: number): string {
	const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
	if (safe < 1_024) return `${Math.round(safe)} B`;
	if (safe < 1_024 * 1_024) return `${Math.max(1, Math.round(safe / 1_024))} KB`;
	const mb = Math.round((safe / (1_024 * 1_024)) * 10) / 10;
	return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export function formatClipMeta(clip: Pick<AudioClip, "durationSeconds" | "sizeBytes">, includeBoth = false): string {
	const duration = formatClipDuration(clip.durationSeconds);
	const size = formatByteSize(clip.sizeBytes);
	if (includeBoth && duration) return `${duration}, ${size}`;
	return duration ?? size;
}

export function recordingLevel(
	elapsedSeconds: number,
	settings: Pick<Settings, "warnSeconds" | "maxSeconds">,
): "normal" | "warning" | "error" {
	if (elapsedSeconds >= settings.maxSeconds) return "error";
	if (elapsedSeconds >= settings.warnSeconds) return "warning";
	return "normal";
}

function fitRightAligned(
	candidates: readonly string[],
	width: number,
	measure: (text: string) => number,
	truncate: (text: string, width: number) => string,
): string | undefined {
	for (const candidate of candidates) {
		const candidateWidth = measure(candidate);
		if (candidateWidth <= width) {
			const padding = " ".repeat(width - candidateWidth);
			return truncate(`${padding}${candidate}`, width);
		}
	}
	return undefined;
}

function stagedCandidates(
	clips: readonly StagedClip[],
	modelSupported: boolean,
	modelLabel: string | undefined,
	style: Style,
): string[] {
	const first = clips[0];
	const fullClip = clips.length === 1
		? `♪ #${first.index} ${first.clip.name} (${formatClipMeta(first.clip, true)})`
		: `♪ ${clips.length} clips (${clips.map((entry) => `#${entry.index} ${formatClipMeta(entry.clip)}`).join(", ")})`;
	const shortClip = clips.length === 1
		? `♪ #${first.index} (${formatClipMeta(first.clip)})`
		: `♪ ${clips.length} clips (${formatByteSize(clips.reduce((sum, entry) => sum + entry.clip.sizeBytes, 0))})`;
	const minClip = clips.length === 1 ? `♪ #${first.index}` : `♪ ${clips.length} clips`;

	if (!modelSupported) {
		const target = modelLabel ?? "active model";
		return [
			style(`${shortClip}  ·  ${target} does not support audio`, "warning"),
			style(`${shortClip}  ·  no audio support`, "warning"),
			style(`${minClip} (no audio)`, "warning"),
		];
	}

	return [
		`${style(fullClip, "normal")}${style("  ·  enter send  ·  ctrl+c clear", "dim")}`,
		`${style(shortClip, "normal")}${style("  ·  enter send", "dim")}`,
		style(shortClip, "normal"),
		style(minClip, "normal"),
	];
}

export function formatWidgetLine(
	state: WidgetState,
	width: number,
	settings: Pick<Settings, "warnSeconds" | "maxSeconds">,
	options: FormatOptions = {},
): string | undefined {
	if (state.kind === "idle" || width <= 0) return undefined;
	const style = options.style ?? ((text: string) => text);
	const measure = options.visibleWidth ?? ((text: string) => text.length);
	const truncate = options.truncateToWidth ?? ((text: string) => text);

	if (state.kind === "recording") {
		const elapsed = formatClipDuration(state.elapsedSeconds) ?? "0:00";
		const max = formatClipDuration(settings.maxSeconds) ?? "5:00";
		const level = recordingLevel(state.elapsedSeconds, settings);
		const shortcut = state.shortcut ?? "ctrl+shift+r";
		const badge = style("● rec", "error");
		const clockFull = style(` ${elapsed} / ${max}`, level);
		const clockShort = style(` ${elapsed}`, level);
		const candidates = [
			`${badge}${clockFull}${style(`  ·  ${shortcut} stop  ·  /voice-recorder cancel`, "dim")}`,
			`${badge}${clockFull}${style(`  ·  ${shortcut} stop`, "dim")}`,
			`${badge}${clockFull}`,
			`${badge}${clockShort}`,
		];
		return fitRightAligned(candidates, width, measure, truncate);
	}

	if (state.clips.length === 0) return undefined;
	return fitRightAligned(
		stagedCandidates(state.clips, state.modelSupported, state.modelLabel, style),
		width,
		measure,
		truncate,
	);
}
