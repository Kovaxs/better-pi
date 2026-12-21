import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ALL_AUDIO_FORMATS, extensionForFormat, type InspectedAudio } from "./audio.ts";
import type { AudioClip, AudioFormat, LoadedAudioClip } from "./types.ts";

export const CUSTOM_ENTRY_TYPE = "voice-recorder";

const validFormats = new Set<AudioFormat>(ALL_AUDIO_FORMATS);

export function generateClipId(): string {
	return randomBytes(6).toString("hex");
}

export async function saveAudioClip(
	clipsDir: string,
	inspected: InspectedAudio,
	name: string,
	now = Date.now(),
): Promise<AudioClip> {
	const id = generateClipId();
	const fileName = `${id}${extensionForFormat(inspected.format)}`;
	const finalPath = join(clipsDir, fileName);
	const temporary = join(clipsDir, `.${process.pid}.${now}.${id}.tmp`);
	await mkdir(clipsDir, { recursive: true, mode: 0o700 });
	try {
		await writeFile(temporary, inspected.buffer, { mode: 0o600 });
		await rename(temporary, finalPath);
	} finally {
		await unlink(temporary).catch(() => {});
	}
	return {
		id,
		name,
		filePath: finalPath,
		format: inspected.format,
		mimeType: inspected.mimeType,
		sizeBytes: inspected.buffer.length,
		...(inspected.durationSeconds !== undefined ? { durationSeconds: inspected.durationSeconds } : {}),
		createdAt: now,
	};
}

export async function loadClipData(clip: AudioClip): Promise<LoadedAudioClip | undefined> {
	try {
		const buffer = await readFile(clip.filePath);
		if (buffer.length === 0) return undefined;
		return { ...clip, data: buffer.toString("base64") };
	} catch {
		return undefined;
	}
}

export async function pruneStoredClips(
	clipsDir: string,
	keepClips: number,
	protectedIds: ReadonlySet<string> = new Set(),
): Promise<void> {
	let names: string[];
	try {
		names = await readdir(clipsDir);
	} catch {
		return;
	}
	const entries: { path: string; id: string; mtimeMs: number }[] = [];
	for (const name of names) {
		if (name.startsWith(".")) continue;
		const fullPath = join(clipsDir, name);
		const metadata = await stat(fullPath).catch(() => undefined);
		if (!metadata?.isFile()) continue;
		const dot = name.indexOf(".");
		const id = dot > 0 ? name.slice(0, dot) : name;
		entries.push({ path: fullPath, id, mtimeMs: metadata.mtimeMs });
	}
	if (entries.length <= keepClips) return;
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const keepPaths = new Set<string>();
	for (const entry of entries) {
		if (protectedIds.has(entry.id)) keepPaths.add(entry.path);
	}
	for (const entry of entries) {
		if (keepPaths.size >= keepClips) break;
		keepPaths.add(entry.path);
	}
	for (const entry of entries) {
		if (!keepPaths.has(entry.path)) {
			await unlink(entry.path).catch(() => {});
		}
	}
}

function parseClipRecord(value: unknown): AudioClip | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	if (typeof input.id !== "string" || !/^[a-z0-9]{6,32}$/.test(input.id)) return undefined;
	if (typeof input.name !== "string" || input.name.trim() === "") return undefined;
	if (typeof input.filePath !== "string" || input.filePath.trim() === "") return undefined;
	if (typeof input.format !== "string" || !validFormats.has(input.format as AudioFormat)) return undefined;
	if (typeof input.mimeType !== "string" || input.mimeType.trim() === "") return undefined;
	if (typeof input.sizeBytes !== "number" || !Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) return undefined;
	if (typeof input.createdAt !== "number" || !Number.isFinite(input.createdAt)) return undefined;
	if (
		input.durationSeconds !== undefined &&
		(typeof input.durationSeconds !== "number" || !Number.isFinite(input.durationSeconds) || input.durationSeconds < 0)
	) {
		return undefined;
	}
	return {
		id: input.id,
		name: basename(input.name.trim()) || "audio",
		filePath: input.filePath,
		format: input.format as AudioFormat,
		mimeType: input.mimeType,
		sizeBytes: input.sizeBytes,
		...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds as number } : {}),
		createdAt: input.createdAt,
	};
}

export function validateStoredClipEntry(value: unknown): AudioClip[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return [];
	const input = value as Record<string, unknown>;
	if (!Array.isArray(input.clips)) return [];
	return input.clips.map(parseClipRecord).filter((clip): clip is AudioClip => clip !== undefined);
}

export function collectBranchClips(branchEntries: readonly unknown[]): Map<string, AudioClip> {
	const clips = new Map<string, AudioClip>();
	for (const raw of branchEntries) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const entry = raw as Record<string, unknown>;
		if (entry.type !== "custom" || entry.customType !== CUSTOM_ENTRY_TYPE) continue;
		for (const clip of validateStoredClipEntry(entry.data)) {
			clips.set(clip.id, clip);
		}
	}
	return clips;
}
