import type { UsageAdapter } from "../types.ts";
import { codexAdapter } from "./codex.ts";
import { googleAiUltraAdapter } from "./google-ai-ultra.ts";
import { openCodeGoAdapter } from "./opencode-go.ts";

const adapters: UsageAdapter[] = [codexAdapter, openCodeGoAdapter, googleAiUltraAdapter];

export function adapterFor(provider: string | undefined): UsageAdapter | undefined {
	return adapters.find((adapter) => adapter.provider === provider);
}
