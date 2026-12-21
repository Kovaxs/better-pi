import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { inspectAudioBuffer, type InspectedAudio } from "./audio.ts";
import { AudioError, type RecorderBackendId } from "./types.ts";

export type StopMode = "stdin-q" | "stdin-eof" | "sigint";

export interface RecorderCommand {
	backend: RecorderBackendId;
	command: string;
	args: string[];
	stopMode: StopMode;
}

export interface RecorderPlanOptions {
	outputPath: string;
	sampleRate: number;
	device: string | null;
}

export interface ActiveRecording {
	readonly backend: RecorderBackendId;
	readonly startedAt: number;
	stop(maxBytes?: number): Promise<InspectedAudio>;
	cancel(): Promise<void>;
}

const SWIFT_RECORDER_SCRIPT = [
	"import AVFoundation",
	"import Foundation",
	"let url = URL(fileURLWithPath: CommandLine.arguments[1])",
	"let rate = Double(CommandLine.arguments[2]) ?? 16000.0",
	"let settings: [String: Any] = [",
	"  AVFormatIDKey: Int(kAudioFormatLinearPCM),",
	"  AVSampleRateKey: rate,",
	"  AVNumberOfChannelsKey: 1,",
	"  AVLinearPCMBitDepthKey: 16,",
	"  AVLinearPCMIsFloatKey: false,",
	"  AVLinearPCMIsBigEndianKey: false",
	"]",
	"let recorder = try AVAudioRecorder(url: url, settings: settings)",
	"guard recorder.prepareToRecord(), recorder.record() else {",
	"  fputs(\"Failed to start microphone recording\\n\", stderr)",
	"  exit(1)",
	"}",
	"_ = readLine()",
	"recorder.stop()",
].join("\n");

export function hasExecutableOnPath(
	name: string,
	envPath = process.env.PATH ?? "",
	platform: NodeJS.Platform = process.platform,
	pathext = process.env.PATHEXT ?? ".EXE;.CMD;.BAT",
): boolean {
	if (!name || !envPath) return false;
	const dirs = envPath.split(delimiter).filter(Boolean);
	const extensions = platform === "win32"
		? ["", ...pathext.split(";").filter(Boolean)]
		: [""];
	const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
	for (const dir of dirs) {
		for (const ext of extensions) {
			try {
				accessSync(join(dir, `${name}${ext}`), mode);
				return true;
			} catch {
				// Keep searching PATH entries.
			}
		}
	}
	return false;
}

export function avfoundationInput(device: string | null): string {
	if (!device) return ":default";
	return device.includes(":") ? device : `:${device}`;
}

export function parseDirectShowAudioDevice(output: string): string | undefined {
	const match = output.match(/"([^"\r\n]+)"\s+\(audio\)/i);
	return match?.[1]?.trim() || undefined;
}

export function selectRecorderCommand(
	platform: NodeJS.Platform,
	hasCommand: (name: string) => boolean,
	options: RecorderPlanOptions,
): RecorderCommand | undefined {
	const rate = String(options.sampleRate);
	const { device, outputPath } = options;

	if (platform === "darwin") {
		if (hasCommand("ffmpeg")) {
			return {
				backend: "ffmpeg",
				command: "ffmpeg",
				args: [
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-f",
					"avfoundation",
					"-i",
					avfoundationInput(device),
					"-ac",
					"1",
					"-ar",
					rate,
					"-c:a",
					"pcm_s16le",
					outputPath,
				],
				stopMode: "stdin-q",
			};
		}
		if (hasCommand("sox")) {
			const inputArgs = device ? ["-t", "coreaudio", device] : ["-d"];
			return {
				backend: "sox",
				command: "sox",
				args: ["-q", ...inputArgs, "-c", "1", "-r", rate, "-b", "16", "-e", "signed-integer", outputPath],
				stopMode: "sigint",
			};
		}
		if (!device && hasCommand("rec")) {
			return {
				backend: "rec",
				command: "rec",
				args: ["-q", "-c", "1", "-r", rate, "-b", "16", "-e", "signed-integer", outputPath],
				stopMode: "sigint",
			};
		}
		if (!device && hasCommand("swift")) {
			return {
				backend: "swift",
				command: "swift",
				args: ["-e", SWIFT_RECORDER_SCRIPT, outputPath, rate],
				stopMode: "stdin-eof",
			};
		}
		return undefined;
	}

	if (platform === "linux") {
		if (hasCommand("pw-record")) {
			return {
				backend: "pw-record",
				command: "pw-record",
				args: [...(device ? ["--target", device] : []), "--rate", rate, "--channels", "1", "--format", "s16", outputPath],
				stopMode: "sigint",
			};
		}
		if (hasCommand("parecord")) {
			return {
				backend: "parecord",
				command: "parecord",
				args: [
					...(device ? ["--device", device] : []),
					"--file-format=wav",
					`--rate=${rate}`,
					"--channels=1",
					"--format=s16le",
					outputPath,
				],
				stopMode: "sigint",
			};
		}
		if (hasCommand("arecord")) {
			return {
				backend: "arecord",
				command: "arecord",
				args: ["-q", ...(device ? ["-D", device] : []), "-f", "S16_LE", "-r", rate, "-c", "1", "-t", "wav", outputPath],
				stopMode: "sigint",
			};
		}
		if (hasCommand("ffmpeg")) {
			return {
				backend: "ffmpeg",
				command: "ffmpeg",
				args: [
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-f",
					"pulse",
					"-i",
					device ?? "default",
					"-ac",
					"1",
					"-ar",
					rate,
					"-c:a",
					"pcm_s16le",
					outputPath,
				],
				stopMode: "stdin-q",
			};
		}
		if (hasCommand("sox")) {
			return {
				backend: "sox",
				command: "sox",
				args: ["-q", "-d", "-c", "1", "-r", rate, "-b", "16", "-e", "signed-integer", outputPath],
				stopMode: "sigint",
			};
		}
		if (hasCommand("rec")) {
			return {
				backend: "rec",
				command: "rec",
				args: ["-q", "-c", "1", "-r", rate, "-b", "16", "-e", "signed-integer", outputPath],
				stopMode: "sigint",
			};
		}
		return undefined;
	}

	if (platform === "win32") {
		if (hasCommand("sox")) {
			return {
				backend: "sox",
				command: "sox",
				args: ["-q", "-t", "waveaudio", device ?? "default", "-c", "1", "-r", rate, "-b", "16", "-e", "signed-integer", outputPath],
				stopMode: "sigint",
			};
		}
		if (hasCommand("ffmpeg") && device) {
			return {
				backend: "ffmpeg",
				command: "ffmpeg",
				args: [
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-f",
					"dshow",
					"-i",
					`audio=${device}`,
					"-ac",
					"1",
					"-ar",
					rate,
					"-c:a",
					"pcm_s16le",
					outputPath,
				],
				stopMode: "stdin-q",
			};
		}
	}

	return undefined;
}

export function detectRecorderBackend(
	platform: NodeJS.Platform = process.platform,
	hasCommand: (name: string) => boolean = (name) => hasExecutableOnPath(name),
	device: string | null = null,
): RecorderBackendId | undefined {
	const selected = selectRecorderCommand(platform, hasCommand, {
		outputPath: "probe.wav",
		sampleRate: 16_000,
		device: platform === "win32" && !device ? "default" : device,
	});
	return selected?.backend;
}

function summarizeStderr(stderr: string, fallback: string): string {
	const firstLine = stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return fallback;
	return firstLine.length > 180 ? `${firstLine.slice(0, 179)}…` : firstLine;
}

async function discoverWindowsDirectShowAudioDevice(): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn("ffmpeg", ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], {
			stdio: ["ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		let stderr = "";
		const timeout = setTimeout(() => {
			child.kill();
			resolve(undefined);
		}, 3_000);
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 16_384) stderr += chunk.toString("utf8");
		});
		child.on("error", () => {
			clearTimeout(timeout);
			resolve(undefined);
		});
		child.on("close", () => {
			clearTimeout(timeout);
			resolve(parseDirectShowAudioDevice(stderr));
		});
	});
}

export async function startRecording(options: {
	tempDir: string;
	sampleRate: number;
	device: string | null;
	onUnexpectedExit?: (error: AudioError) => void;
	platform?: NodeJS.Platform;
	hasCommand?: (name: string) => boolean;
}): Promise<ActiveRecording> {
	const platform = options.platform ?? process.platform;
	const hasCommand = options.hasCommand ?? ((name: string) => hasExecutableOnPath(name));
	let device = options.device;
	if (platform === "win32" && !device && !hasCommand("sox") && hasCommand("ffmpeg")) {
		device = (await discoverWindowsDirectShowAudioDevice()) ?? null;
	}
	await mkdir(options.tempDir, { recursive: true, mode: 0o700 });
	const outputPath = join(options.tempDir, `.rec-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
	const plan = selectRecorderCommand(platform, hasCommand, {
		outputPath,
		sampleRate: options.sampleRate,
		device,
	});
	if (!plan) {
		throw new AudioError(
			"No microphone recorder found; install ffmpeg or sox (or pw-record/arecord on Linux)",
			"recorder_missing",
		);
	}

	const child = spawn(plan.command, plan.args, {
		stdio: ["pipe", "ignore", "pipe"],
		windowsHide: true,
	});

	const startedAt = Date.now();
	let stderr = "";
	let stopping = false;
	let closed = false;
	let spawnError: Error | undefined;

	child.stderr?.on("data", (chunk: Buffer) => {
		if (stderr.length < 4_096) stderr += chunk.toString("utf8");
	});

	const exitPromise = new Promise<void>((resolve) => {
		child.on("error", (error) => {
			spawnError = error;
			closed = true;
			resolve();
			if (!stopping) {
				void unlink(outputPath).catch(() => {});
				options.onUnexpectedExit?.(
					new AudioError(`Failed to launch ${plan.backend}`, "recorder_failed", error),
				);
			}
		});
		child.on("close", (code) => {
			closed = true;
			resolve();
			if (!stopping) {
				void unlink(outputPath).catch(() => {});
				options.onUnexpectedExit?.(
					new AudioError(
						summarizeStderr(stderr, `${plan.backend} exited unexpectedly${code !== null ? ` (code ${code})` : ""}`),
						"recorder_failed",
					),
				);
			}
		});
	});

	return {
		backend: plan.backend,
		startedAt,
		async stop(maxBytes?: number): Promise<InspectedAudio> {
			stopping = true;
			if (!closed) {
				try {
					if (plan.stopMode === "stdin-q") {
						child.stdin?.write("q\n");
						child.stdin?.end();
					} else if (plan.stopMode === "stdin-eof") {
						child.stdin?.end();
					} else {
						child.kill("SIGINT");
					}
				} catch {
					try {
						child.kill("SIGINT");
					} catch {
						// Process already exited.
					}
				}
				const sigintTimer = setTimeout(() => {
					if (!closed) {
						try {
							child.kill("SIGINT");
						} catch {
							// Ignore.
						}
					}
				}, 900);
				const killTimer = setTimeout(() => {
					if (!closed) {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore.
						}
					}
				}, 2_200);
				try {
					await exitPromise;
				} finally {
					clearTimeout(sigintTimer);
					clearTimeout(killTimer);
				}
			}

			try {
				if (spawnError) {
					throw new AudioError(`Failed to run ${plan.backend}`, "recorder_failed", spawnError);
				}
				let raw: Buffer;
				try {
					raw = await readFile(outputPath);
				} catch (error) {
					throw new AudioError(
						summarizeStderr(stderr, "Recorder did not produce an audio file; check microphone permissions"),
						"recorder_failed",
						error,
					);
				}
				return inspectAudioBuffer(raw, { fileName: "recording.wav", maxBytes });
			} finally {
				await unlink(outputPath).catch(() => {});
			}
		},
		async cancel(): Promise<void> {
			stopping = true;
			if (!closed) {
				try {
					child.stdin?.destroy();
					child.kill("SIGKILL");
				} catch {
					// Ignore.
				}
				await exitPromise;
			}
			await unlink(outputPath).catch(() => {});
		},
	};
}

export async function transcodeAudioToWav(options: {
	inputPath: string;
	tempDir: string;
	sampleRate: number;
	maxBytes?: number;
	platform?: NodeJS.Platform;
	hasCommand?: (name: string) => boolean;
}): Promise<InspectedAudio> {
	const platform = options.platform ?? process.platform;
	const hasCommand = options.hasCommand ?? ((name: string) => hasExecutableOnPath(name));
	const useAfconvert = platform === "darwin" && hasCommand("afconvert");
	const useFfmpeg = hasCommand("ffmpeg");
	if (!useAfconvert && !useFfmpeg) {
		throw new AudioError(
			"Active model requires WAV or MP3 audio; install ffmpeg to convert this format automatically",
			"unsupported_format",
		);
	}
	await mkdir(options.tempDir, { recursive: true, mode: 0o700 });
	const outputPath = join(options.tempDir, `.conv-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
	const command = useAfconvert ? "afconvert" : "ffmpeg";
	const args = useAfconvert
		? ["-f", "WAVE", "-d", `LEI16@${options.sampleRate}`, "-c", "1", options.inputPath, outputPath]
		: [
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-i",
			options.inputPath,
			"-ac",
			"1",
			"-ar",
			String(options.sampleRate),
			"-c:a",
			"pcm_s16le",
			outputPath,
		];

	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(command, args, {
				stdio: ["ignore", "ignore", "pipe"],
				windowsHide: true,
			});
			let stderr = "";
			const timeout = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new AudioError("Audio format conversion timed out", "recorder_failed"));
			}, 20_000);
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < 4_096) stderr += chunk.toString("utf8");
			});
			child.on("error", (error) => {
				clearTimeout(timeout);
				reject(new AudioError(`Failed to run ${command} for audio conversion`, "recorder_failed", error));
			});
			child.on("close", (code) => {
				clearTimeout(timeout);
				if (code !== 0) {
					reject(new AudioError(summarizeStderr(stderr, `Audio conversion failed (code ${code ?? "unknown"})`), "invalid_audio"));
					return;
				}
				resolve();
			});
		});
		const raw = await readFile(outputPath);
		return inspectAudioBuffer(raw, { fileName: "converted.wav", maxBytes: options.maxBytes });
	} finally {
		await unlink(outputPath).catch(() => {});
	}
}
