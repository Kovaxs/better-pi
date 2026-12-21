# voice-recorder

Record voice prompts or attach audio files and send them directly to audio-capable models.

```text
    ● rec 0:07 / 5:00  ·  ctrl+shift+r stop  ·  /voice-recorder cancel
╭────────────────────────────────────────────────────────────────────╮
│ › Ask pi anything…                                                 │
╰────────────────────────────────────────────────────────────────────╯
```

Press `ctrl+shift+r` again to stage the clip into your draft, add optional instructions, and press `Enter`:

```text
             ♪ #1 voice-1.wav (0:07, 224 KB)  ·  enter send  ·  ctrl+c clear
╭────────────────────────────────────────────────────────────────────╮
│ › [audio #1] Refactor the cache module as described                │
╰────────────────────────────────────────────────────────────────────╯
```

You can also reference existing `.wav`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.flac`, `.aiff`, or `.webm` files inline with `@recording.wav` (including pi's `@` file autocomplete and quoted `@"Voice Memo.m4a"` paths). When idle with nothing staged, the widget disappears completely.

## Providers and models

| API / Provider | Supported models | Wire payload |
|---|---|---|
| `google-generative-ai`, `google-vertex` (`google`, `google-vertex`, `opencode`, `opencode-go`) | Gemini 2.5, 3.x, and 4.x chat models | `contents[].parts[].inlineData` |
| `google-interactions` (`google-ai-ultra`) | Gemini 3.5 and 4.x chat models | `input[].content[]` (`type: "audio"`) |
| `openai-completions` (`openrouter`, `github-copilot`, `opencode`, `nvidia`, custom servers) | Gemini, `gpt-audio*`, `gpt-4o*audio*`, `gpt-6.3-astra*`, Voxtral, Qwen Omni, Nemotron Omni, MiMo 2.6, Muse, Inkling, `openrouter/auto*` | `messages[].content[]` (`type: "input_audio"`) |
| `openai-responses`, `azure-openai-responses` (`openai`, `azure`, `cloudflare-ai-gateway`) | `gpt-6.3-astra*` | `input[].content[]` (`type: "input_audio"` data URL) |
| `mistral-conversations` (`mistral`) | `voxtral-*` chat models | `messages[].content[]` (`input_audio` base64) |
| `bedrock-converse-stream` (`amazon-bedrock`) | `mistral.voxtral-*` models | `messages[].content[].audio` (`AudioBlock`) |

Unsupported models (such as Claude or text/vision-only GPT models) warn in the widget above the prompt and keep staged clips in the editor until you switch models or clear them. If you switch to a non-audio model later in the same session, earlier audio turns downgrade cleanly to text placeholders so follow-up turns still succeed.

## Command and shortcut

```text
ctrl+shift+r                        Start or stop microphone recording
@path/to/audio.wav                  Attach an audio file inline in any prompt
/voice-recorder                     Show model audio support, recorder backend, and staged clips
/voice-recorder record              Start microphone recording
/voice-recorder stop                Stop recording and stage (or send when autoSend is on)
/voice-recorder cancel              Cancel active recording without saving
/voice-recorder attach <file>       Stage an existing audio file into the prompt
/voice-recorder send [file] [text]  Send an audio file or staged clips immediately
/voice-recorder clear               Clear staged clips and active recording
/voice-recorder auto-send on|off    Send recordings immediately when stopped
```

Microphone capture records 16 kHz mono 16-bit PCM WAV using `ffmpeg` (`:default` via AVFoundation on macOS, PulseAudio on Linux, DirectShow on Windows), `sox` / `rec`, `pw-record` / `parecord` / `arecord` on Linux, or native macOS `AVAudioRecorder` via `swift`. Attaching existing audio files works on every platform with no external tools; models that only accept `wav` or `mp3` transcode other formats automatically when `afconvert` (macOS) or `ffmpeg` is available.

## Settings

Settings live in `~/.pi/agent/voice-recorder/settings.json` (or the equivalent directory when `PI_CODING_AGENT_DIR` is set):

```json
{
  "autoSend": false,
  "maxSeconds": 300,
  "warnSeconds": 240,
  "maxMegabytes": 20,
  "sampleRate": 16000,
  "keepClips": 50,
  "device": null,
  "defaultPrompt": "Follow the spoken instructions or answer the question in the attached audio.",
  "extraModels": []
}
```

Invalid values fall back to defaults. Add `provider/model-id` or wildcard patterns (such as `"ollama/*omni*"` or `"*"`) to `extraModels` to enable audio injection for custom models on supported APIs. Recorded and attached clips are stored with `0600` permissions in `~/.pi/agent/voice-recorder/clips/` and pruned automatically to `keepClips` while preserving clips referenced by the active session branch.

## How it works

- `session_start` loads settings, rebuilds clip metadata from `ctx.sessionManager.getBranch()`, and prunes old clip files; `session_tree` resyncs clip metadata across `/tree` and `/fork`, and `model_select` updates model compatibility in the widget.
- `registerShortcut` binds `ctrl+shift+r` to toggle recording, and `setWidget("voice-recorder", …, { placement: "aboveEditor" })` renders the right-aligned timer or staged clip bar with narrow-terminal width degradation.
- `input` resolves `[audio #N]` tokens and `@file` audio references into lightweight transcript markers (keeping binary data out of `ImageContent`, which pi's image normalizer would reject), while `registerMarkdownTransformer` hides internal clip IDs in rendered user messages.
- `before_agent_start` persists clip metadata with `pi.appendEntry("voice-recorder", …)` so sessions survive `/reload` and `/resume` without bloating `.jsonl` transcripts with base64 audio.
- `before_provider_request` injects the provider-specific audio block into user messages for supported models (or downgrades markers to text notices after switching to a non-audio model).
- `session_shutdown` cancels any active recorder process, clears the timer, and removes the widget. Print, JSON, and RPC modes attach `@file` audio without creating terminal timers or widgets.

Run the pure-logic tests with:

```sh
node --test "tunings/*/test/*.test.ts"
```
