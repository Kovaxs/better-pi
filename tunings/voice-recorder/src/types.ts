export type AudioFormat = "wav" | "mp3" | "m4a" | "aac" | "ogg" | "opus" | "flac" | "aiff" | "webm";

export type AudioApiId =
	| "google-generative-ai"
	| "google-vertex"
	| "google-interactions"
	| "openai-completions"
	| "openai-responses"
	| "azure-openai-responses"
	| "openai-codex-responses"
	| "mistral-conversations"
	| "bedrock-converse-stream";

export type RecorderBackendId = "ffmpeg" | "sox" | "rec" | "pw-record" | "parecord" | "arecord" | "swift";

export interface AudioClip {
	id: string;
	name: string;
	filePath: string;
	format: AudioFormat;
	mimeType: string;
	sizeBytes: number;
	durationSeconds?: number;
	createdAt: number;
}

export interface LoadedAudioClip extends AudioClip {
	data: string;
}

export interface StagedClip {
	index: number;
	clip: AudioClip;
}

export interface Settings {
	autoSend: boolean;
	maxSeconds: number;
	warnSeconds: number;
	maxMegabytes: number;
	sampleRate: number;
	keepClips: number;
	device: string | null;
	defaultPrompt: string;
	extraModels: string[];
}

export interface ModelDescriptor {
	id: string;
	api: string;
	provider: string;
	name?: string;
}

export interface InjectOptions {
	defaultPrompt: string;
}

export interface AudioAdapter {
	readonly apis: readonly AudioApiId[];
	readonly label: string;
	supportsModel(model: ModelDescriptor): boolean;
	supportedFormats(model: ModelDescriptor): readonly AudioFormat[];
	inject(payload: unknown, resolveClip: (id: string) => LoadedAudioClip | undefined, options: InjectOptions): unknown;
}

export type AudioErrorCode =
	| "unsupported_model"
	| "unsupported_format"
	| "recorder_missing"
	| "recorder_failed"
	| "empty_audio"
	| "too_large"
	| "file_missing"
	| "invalid_audio";

export class AudioError extends Error {
	readonly code: AudioErrorCode;
	override readonly cause?: unknown;

	constructor(message: string, code: AudioErrorCode, cause?: unknown) {
		super(message);
		this.name = "AudioError";
		this.code = code;
		this.cause = cause;
	}
}
