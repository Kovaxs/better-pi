import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { registerVoiceRecorder } from "./src/extension.ts";

export default function (pi: ExtensionAPI) {
	registerVoiceRecorder(pi, {
		getBaseDir: () => join(getAgentDir(), "voice-recorder"),
		shortcut: Key.ctrlShift("r"),
		visibleWidth,
		truncateToWidth,
	});
}
