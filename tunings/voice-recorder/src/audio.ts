import { extname } from "node:path";
import { AudioError, type AudioFormat } from "./types.ts";

export const ALL_AUDIO_FORMATS: readonly AudioFormat[] = Object.freeze([
	"wav",
	"mp3",
	"m4a",
	"aac",
	"ogg",
	"opus",
	"flac",
	"aiff",
	"webm",
]);

const EXTENSION_FORMATS: Readonly<Record<string, AudioFormat>> = {
	".wav": "wav",
	".wave": "wav",
	".mp3": "mp3",
	".mpeg": "mp3",
	".mpga": "mp3",
	".m4a": "m4a",
	".mp4a": "m4a",
	".aac": "aac",
	".ogg": "ogg",
	".oga": "ogg",
	".opus": "opus",
	".flac": "flac",
	".aiff": "aiff",
	".aif": "aiff",
	".aifc": "aiff",
	".webm": "webm",
};

const FORMAT_MIME_TYPES: Readonly<Record<AudioFormat, string>> = {
	wav: "audio/wav",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	opus: "audio/opus",
	flac: "audio/flac",
	aiff: "audio/aiff",
	webm: "audio/webm",
};

const FORMAT_EXTENSIONS: Readonly<Record<AudioFormat, string>> = {
	wav: ".wav",
	mp3: ".mp3",
	m4a: ".m4a",
	aac: ".aac",
	ogg: ".ogg",
	opus: ".opus",
	flac: ".flac",
	aiff: ".aiff",
	webm: ".webm",
};

export interface WavInfo {
	channels: number;
	sampleRate: number;
	byteRate: number;
	bitsPerSample: number;
	dataOffset: number;
	dataSize: number;
	durationSeconds?: number;
}

export interface InspectedAudio {
	buffer: Buffer;
	format: AudioFormat;
	mimeType: string;
	durationSeconds?: number;
}

export function mimeTypeForFormat(format: AudioFormat): string {
	return FORMAT_MIME_TYPES[format];
}

export function extensionForFormat(format: AudioFormat): string {
	return FORMAT_EXTENSIONS[format];
}

export function formatFromExtension(filePath: string | undefined): AudioFormat | undefined {
	if (!filePath) return undefined;
	return EXTENSION_FORMATS[extname(filePath).toLowerCase()];
}

export function isAudioPath(filePath: string): boolean {
	return formatFromExtension(filePath) !== undefined;
}

function asciiAt(buffer: Uint8Array, offset: number, text: string): boolean {
	if (offset < 0 || buffer.length < offset + text.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (buffer[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

function bytesAt(buffer: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (offset < 0 || buffer.length < offset + expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		if (buffer[offset + i] !== expected[i]) return false;
	}
	return true;
}

function containsAscii(buffer: Uint8Array, limit: number, needle: string): boolean {
	const end = Math.min(buffer.length, limit) - needle.length;
	for (let i = 0; i <= end; i++) {
		if (asciiAt(buffer, i, needle)) return true;
	}
	return false;
}

function isKnownNonAudioMagic(buffer: Uint8Array): boolean {
	return (
		bytesAt(buffer, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || // PNG
		bytesAt(buffer, 0, [0xff, 0xd8, 0xff]) || // JPEG
		asciiAt(buffer, 0, "GIF87a") ||
		asciiAt(buffer, 0, "GIF89a") ||
		(asciiAt(buffer, 0, "RIFF") && asciiAt(buffer, 8, "WEBP")) ||
		asciiAt(buffer, 0, "%PDF-") ||
		bytesAt(buffer, 0, [0x50, 0x4b, 0x03, 0x04]) // ZIP
	);
}

export function detectAudioFormat(
	buffer: Uint8Array,
	fileName?: string,
): { format: AudioFormat; mimeType: string } | undefined {
	if (buffer.length < 4 || isKnownNonAudioMagic(buffer)) return undefined;
	const extFormat = formatFromExtension(fileName);

	if (asciiAt(buffer, 0, "RIFF") && asciiAt(buffer, 8, "WAVE")) {
		return { format: "wav", mimeType: FORMAT_MIME_TYPES.wav };
	}
	if (asciiAt(buffer, 0, "fLaC")) {
		return { format: "flac", mimeType: FORMAT_MIME_TYPES.flac };
	}
	if (asciiAt(buffer, 0, "OggS")) {
		const format = containsAscii(buffer, 96, "OpusHead") || extFormat === "opus" ? "opus" : "ogg";
		return { format, mimeType: FORMAT_MIME_TYPES[format] };
	}
	if (asciiAt(buffer, 0, "FORM") && (asciiAt(buffer, 8, "AIFF") || asciiAt(buffer, 8, "AIFC"))) {
		return { format: "aiff", mimeType: FORMAT_MIME_TYPES.aiff };
	}
	if (asciiAt(buffer, 0, "ID3")) {
		return { format: "mp3", mimeType: FORMAT_MIME_TYPES.mp3 };
	}
	if (bytesAt(buffer, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
		if (containsAscii(buffer, 96, "webm") || extFormat === "webm") {
			return { format: "webm", mimeType: FORMAT_MIME_TYPES.webm };
		}
		return undefined;
	}
	if (asciiAt(buffer, 4, "ftyp")) {
		if (asciiAt(buffer, 8, "M4A ") || asciiAt(buffer, 8, "M4B ") || extFormat === "m4a" || extFormat === "aac") {
			return { format: "m4a", mimeType: FORMAT_MIME_TYPES.m4a };
		}
	}
	if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x18) !== 0x08) {
		const layer = (buffer[1] >> 1) & 0x03;
		if (layer === 0 && (buffer[1] & 0x06) === 0x00) {
			return { format: "aac", mimeType: FORMAT_MIME_TYPES.aac };
		}
		if (layer === 1 || layer === 2 || layer === 3) {
			return { format: "mp3", mimeType: FORMAT_MIME_TYPES.mp3 };
		}
	}
	if (extFormat) {
		return { format: extFormat, mimeType: FORMAT_MIME_TYPES[extFormat] };
	}
	return undefined;
}

// CLI recorders terminated with SIGINT (arecord, pw-record, interrupted sox) often leave
// 0 or 0xFFFFFFFF placeholder lengths in the RIFF/data headers; patch them to the real byte size.
export function repairWavHeader(buffer: Buffer): Buffer {
	if (buffer.length < 44 || !asciiAt(buffer, 0, "RIFF") || !asciiAt(buffer, 8, "WAVE")) return buffer;
	let offset = 12;
	let dataChunkOffset = -1;
	while (offset + 8 <= buffer.length) {
		const id = buffer.toString("ascii", offset, offset + 4);
		const chunkSize = buffer.readUInt32LE(offset + 4);
		if (id === "data") {
			dataChunkOffset = offset;
			break;
		}
		const padded = chunkSize + (chunkSize % 2);
		if (padded < 0 || offset + 8 + padded > buffer.length) break;
		offset += 8 + padded;
	}
	if (dataChunkOffset === -1) return buffer;
	const expectedRiffSize = buffer.length - 8;
	const currentRiffSize = buffer.readUInt32LE(4);
	const availableDataSize = buffer.length - (dataChunkOffset + 8);
	const currentDataSize = buffer.readUInt32LE(dataChunkOffset + 4);
	const needsRiffFix = currentRiffSize === 0 || currentRiffSize === 0xffff_ffff || currentRiffSize > expectedRiffSize;
	const needsDataFix =
		currentDataSize === 0xffff_ffff ||
		currentDataSize > availableDataSize ||
		(currentDataSize === 0 && availableDataSize > 0);
	if (!needsRiffFix && !needsDataFix) return buffer;
	const repaired = Buffer.from(buffer);
	if (needsRiffFix) repaired.writeUInt32LE(expectedRiffSize, 4);
	if (needsDataFix) repaired.writeUInt32LE(availableDataSize, dataChunkOffset + 4);
	return repaired;
}

export function parseWavInfo(input: Uint8Array): WavInfo | undefined {
	if (input.length < 44 || !asciiAt(input, 0, "RIFF") || !asciiAt(input, 8, "WAVE")) return undefined;
	const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
	let channels = 0;
	let sampleRate = 0;
	let byteRate = 0;
	let bitsPerSample = 0;
	let hasFmt = false;
	let offset = 12;
	while (offset + 8 <= input.length) {
		const isFmt = asciiAt(input, offset, "fmt ");
		const isData = asciiAt(input, offset, "data");
		const rawSize = view.getUint32(offset + 4, true);
		const payloadOffset = offset + 8;
		if (isFmt && rawSize >= 16 && payloadOffset + 16 <= input.length) {
			channels = view.getUint16(payloadOffset + 2, true);
			sampleRate = view.getUint32(payloadOffset + 4, true);
			byteRate = view.getUint32(payloadOffset + 8, true);
			bitsPerSample = view.getUint16(payloadOffset + 14, true);
			hasFmt = true;
		} else if (isData) {
			if (!hasFmt) return undefined;
			const available = input.length - payloadOffset;
			const dataSize = rawSize === 0xffff_ffff || rawSize > available
				? available
				: rawSize === 0 && available > 0
					? available
					: rawSize;
			const effectiveByteRate = byteRate > 0
				? byteRate
				: channels > 0 && sampleRate > 0 && bitsPerSample > 0
					? (sampleRate * channels * bitsPerSample) / 8
					: 0;
			const durationSeconds = effectiveByteRate > 0 && dataSize > 0
				? dataSize / effectiveByteRate
				: undefined;
			return {
				channels,
				sampleRate,
				byteRate: effectiveByteRate,
				bitsPerSample,
				dataOffset: payloadOffset,
				dataSize,
				...(durationSeconds !== undefined ? { durationSeconds } : {}),
			};
		}
		const padded = rawSize + (rawSize % 2);
		if (padded < 0 || payloadOffset + padded > input.length) break;
		offset = payloadOffset + padded;
	}
	return undefined;
}

export function parseFlacDuration(input: Uint8Array): number | undefined {
	if (input.length < 42 || !asciiAt(input, 0, "fLaC")) return undefined;
	const blockType = input[4] & 0x7f;
	const blockLength = (input[5] << 16) | (input[6] << 8) | input[7];
	if (blockType !== 0 || blockLength < 34) return undefined;
	const sampleRate = (input[18] << 12) | (input[19] << 4) | (input[20] >> 4);
	const totalSamples =
		(input[20] & 0x0f) * 2 ** 32 +
		((input[21] << 24) >>> 0) +
		(input[22] << 16) +
		(input[23] << 8) +
		input[24];
	if (sampleRate <= 0 || totalSamples <= 0) return undefined;
	return totalSamples / sampleRate;
}

export function inspectAudioBuffer(
	rawBuffer: Buffer,
	options: { fileName?: string; maxBytes?: number } = {},
): InspectedAudio {
	if (rawBuffer.length === 0) {
		throw new AudioError("Audio file is empty", "empty_audio");
	}
	if (options.maxBytes !== undefined && rawBuffer.length > options.maxBytes) {
		const limitMb = Math.round((options.maxBytes / (1024 * 1024)) * 10) / 10;
		throw new AudioError(`Audio exceeds the ${limitMb} MB size limit`, "too_large");
	}
	const detected = detectAudioFormat(rawBuffer, options.fileName);
	if (!detected) {
		throw new AudioError("Unsupported or unrecognized audio format", "invalid_audio");
	}
	if (detected.format === "wav") {
		const repaired = repairWavHeader(rawBuffer);
		const info = parseWavInfo(repaired);
		if (!info) {
			throw new AudioError("Invalid WAV header", "invalid_audio");
		}
		if (info.dataSize <= 0) {
			throw new AudioError(
				"Recording contained no audio samples; check microphone permissions for your terminal",
				"empty_audio",
			);
		}
		return {
			buffer: repaired,
			format: "wav",
			mimeType: detected.mimeType,
			...(info.durationSeconds !== undefined ? { durationSeconds: info.durationSeconds } : {}),
		};
	}
	const durationSeconds = detected.format === "flac" ? parseFlacDuration(rawBuffer) : undefined;
	return {
		buffer: rawBuffer,
		format: detected.format,
		mimeType: detected.mimeType,
		...(durationSeconds !== undefined ? { durationSeconds } : {}),
	};
}
