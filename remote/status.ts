/**
 * pi-remote status: loaded with -e into pi agents started by pi-remote on the target.
 * Only active when PI_REMOTE_SESSION is set.
 * - writes working/idle/input state to ~/.local/state/pi-remote/<session> for the desktop picker
 * - sends a desktop notification (OSC 777, passed through tmux to Ghostty) when the agent
 *   finishes or needs input; optionally also POSTs to ntfy (PI_REMOTE_NTFY)
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const name = process.env.PI_REMOTE_SESSION;
	if (!name) return;

	const dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-remote");
	const file = join(dir, name);
	const ntfy = process.env.PI_REMOTE_NTFY;
	let state = "idle";
	let prev = "idle";
	let lastText = "";

	const set = (s: string) => {
		state = s;
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, `${s} ${Math.floor(Date.now() / 1000)}\n`);
		} catch {}
	};

	const clean = (s: string, max: number) =>
		s.replace(/[\x00-\x1f\x7f;]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

	const notify = (body: string) => {
		const title = clean(`pi · ${name}`, 60);
		const msg = clean(body, 180) || "Ready";
		const osc = `\x1b]777;notify;${title};${msg}\x07`;
		// inside tmux, wrap in DCS passthrough (needs allow-passthrough on)
		process.stdout.write(process.env.TMUX ? `\x1bPtmux;${osc.replace(/\x1b/g, "\x1b\x1b")}\x1b\\` : osc);
		if (ntfy) fetch(ntfy, { method: "POST", body: msg, headers: { Title: title } }).catch(() => {});
	};

	pi.on("session_start", async () => set("idle"));
	pi.on("agent_start", async () => set("working"));

	pi.on("agent_end", async (event) => {
		for (const m of [...((event as any).messages ?? [])].reverse()) {
			if (m?.role !== "assistant") continue;
			const c = m.content;
			const text = typeof c === "string" ? c : (c ?? []).filter((p: any) => p?.type === "text").map((p: any) => p.text).join(" ");
			if (text.trim()) {
				lastText = text;
				break;
			}
		}
	});

	pi.on("agent_settled", async (event) => {
		set("idle");
		if (!(event as any).aborted) notify(lastText || "Ready for input");
		lastText = "";
	});

	pi.on("ui_prompt_start", async () => {
		prev = state;
		set("input");
		notify("Needs your input");
	});
	pi.on("ui_prompt_end", async () => set(prev));

	pi.on("session_shutdown", async (event) => {
		if ((event as any).reason === "quit") rmSync(file, { force: true });
	});
}
