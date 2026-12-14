/**
 * pihole: drive pi agents running on other machines (e.g. WSL on a work laptop) from this pi.
 *
 *   /remote            pick target → pick running agent or project → opens a terminal window attached to it
 *   /remote add        add a target (ssh host + project folders)
 *   /remote ls         show agents on all targets
 *
 * Agents run inside an invisible tmux on the target, so closing the window never kills them.
 * A background watcher sends desktop notifications when an agent finishes or needs input.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type FolderItem, folderPicker } from "./folder-picker.ts";

type Target = { name: string; host: string; roots: string[]; ntfy?: string };
type Config = {
	targets: Target[];
	/** argv prefix used to open a window; {title} is replaced. The ssh command is appended. */
	terminal?: string[];
	/** seconds between background status polls; 0 disables the watcher */
	watchInterval?: number;
};
type Agent = { name: string; status: string; since: number; attached: boolean; dir: string };
type Listing = { agents: Agent[]; projects: string[] };

const PKG_DIR = dirname(fileURLToPath(import.meta.url));
const REMOTE_SRC = join(PKG_DIR, "remote");
const AGENT_DIR = "~/.cache/pi-remote";
const AGENT = `${AGENT_DIR}/agent.sh`;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-remote.json");
const RUN_DIR = join(process.env.XDG_RUNTIME_DIR || "/tmp", "pi-remote");
const SSH_OPTS = [
	"-o", "ControlMaster=auto",
	"-o", `ControlPath=${join(homedir(), ".ssh")}/pi-remote-%C`,
	"-o", "ControlPersist=15m",
	"-o", "ConnectTimeout=5",
];
/** non-interactive calls must never prompt */
const SSH_BATCH = [...SSH_OPTS, "-o", "BatchMode=yes"];

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const shortHome = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
const ago = (t: number) => {
	const s = Math.max(0, Math.floor(Date.now() / 1000) - t);
	return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
};

function loadConfig(): Config {
	try {
		return { targets: [], ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
	} catch {
		return { targets: [] };
	}
}
function saveConfig(c: Config) {
	mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	writeFileSync(CONFIG_PATH, `${JSON.stringify(c, null, 2)}\n`);
}

function ssh(host: string, cmd: string, input?: Buffer, timeoutMs = 20000): Promise<{ code: number; out: string; err: string }> {
	return new Promise((resolve) => {
		const child = spawn("ssh", [...SSH_BATCH, host, cmd], { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ code: 255, out, err: String(e) });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 255, out, err: err.trim() });
		});
		child.stdin.end(input);
	});
}

/** Push agent.sh + status.ts to the target (once per process per host). */
const installed = new Set<string>();
async function ensureInstalled(t: Target) {
	if (installed.has(t.host)) return;
	// bundle the local terminal's terminfo so tmux on the target accepts TERM (e.g. xterm-ghostty)
	const stage = join(RUN_DIR, "bundle");
	mkdirSync(stage, { recursive: true });
	const files = ["agent.sh", "status.ts"];
	for (const f of files) writeFileSync(join(stage, f), readFileSync(join(REMOTE_SRC, f)));
	const ti = process.env.TERM ? spawnSync("infocmp", ["-x", process.env.TERM], { encoding: "utf8" }) : undefined;
	const ghostty = spawnSync("infocmp", ["-x", "xterm-ghostty"], { encoding: "utf8" });
	const src = [ti?.status === 0 ? ti.stdout : "", ghostty.status === 0 && process.env.TERM !== "xterm-ghostty" ? ghostty.stdout : ""].join("\n");
	if (src.trim()) {
		writeFileSync(join(stage, "terminfo.src"), src);
		files.push("terminfo.src");
	}
	const tar = spawnSync("tar", ["-C", stage, "-cf", "-", ...files]);
	if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
	const r = await ssh(
		t.host,
		`mkdir -p ${AGENT_DIR} && tar -xf - -C ${AGENT_DIR} && chmod +x ${AGENT} && ${AGENT} check`,
		tar.stdout,
	);
	if (r.code !== 0) throw new Error(r.err || r.out || `cannot reach ${t.host}`);
	installed.add(t.host);
}

async function list(t: Target): Promise<Listing> {
	const r = await ssh(t.host, `${AGENT} list ${t.roots.map(sq).join(" ")}`);
	if (r.code !== 0) throw new Error(r.err || `cannot reach ${t.host}`);
	const res: Listing = { agents: [], projects: [] };
	for (const line of r.out.split("\n")) {
		const f = line.split("\t");
		if (f[0] === "run") res.agents.push({ name: f[1], status: f[2], since: +f[3], attached: f[4] !== "0", dir: f[5] });
		else if (f[0] === "new") res.projects.push(f[1]);
	}
	return res;
}

function statusIcon(s: string) {
	return s === "working" ? "◐" : s === "input" ? "?" : s === "idle" ? "●" : "○";
}

function windowTitle(t: Target, name: string) {
	return `pi-remote:${t.name}:${name}`;
}

function focusExisting(title: string): boolean {
	if (!process.env.NIRI_SOCKET) return false;
	const r = spawnSync("niri", ["msg", "-j", "windows"], { encoding: "utf8" });
	if (r.status !== 0) return false;
	try {
		const w = (JSON.parse(r.stdout) as any[]).find((w) => w.title === title);
		if (!w) return false;
		spawnSync("niri", ["msg", "action", "focus-window", "--id", String(w.id)]);
		return true;
	} catch {
		return false;
	}
}

function openWindow(cfg: Config, t: Target, name: string) {
	const title = windowTitle(t, name);
	if (focusExisting(title)) return;
	const term = (cfg.terminal ?? ["ghostty", "--title={title}", "--gtk-single-instance=false", "-e"]).map((a) =>
		a.replace("{title}", title),
	);
	const argv = [...term, "ssh", ...SSH_OPTS, "-t", t.host, `${AGENT} attach ${sq(name)}`];
	const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
	child.unref();
}

function attachHere(ctx: ExtensionContext, t: Target, name: string) {
	return ctx.ui.custom<void>((tui, _theme, _kb, done) => {
		tui.stop();
		process.stdout.write("\x1b[2J\x1b[H");
		spawnSync("ssh", [...SSH_OPTS, "-t", t.host, `${AGENT} attach ${sq(name)}`], { stdio: "inherit" });
		tui.start();
		tui.requestRender(true);
		done();
		return { render: () => [], invalidate: () => {} };
	});
}

function desktopNotify(title: string, body: string, urgent = false) {
	spawn("notify-send", ["-a", "pi-remote", ...(urgent ? ["-u", "critical"] : []), title, body], {
		stdio: "ignore",
		detached: true,
	}).unref();
}

export default function (pi: ExtensionAPI) {
	// ---------- background watcher (one per desktop, elected via lock file) ----------
	let timer: ReturnType<typeof setInterval> | undefined;
	let ownsLock = false;
	const lockFile = join(RUN_DIR, "watcher.pid");
	const last = new Map<string, string>();
	let uiCtx: ExtensionContext | undefined;

	const tryLock = () => {
		mkdirSync(RUN_DIR, { recursive: true });
		if (existsSync(lockFile)) {
			const pid = Number(readFileSync(lockFile, "utf8"));
			if (pid && pid !== process.pid) {
				try {
					process.kill(pid, 0);
					return false; // another live pi owns it
				} catch {}
			}
		}
		writeFileSync(lockFile, String(process.pid));
		return true;
	};

	const poll = async () => {
		const cfg = loadConfig();
		if (!ownsLock) ownsLock = tryLock();
		const summary: string[] = [];
		for (const t of cfg.targets) {
			let l: Listing;
			try {
				await ensureInstalled(t);
				l = await list(t);
			} catch {
				continue;
			}
			for (const a of l.agents) {
				const key = `${t.name}/${a.name}`;
				const prev = last.get(key);
				if (ownsLock && prev && prev !== a.status && !a.attached) {
					if (a.status === "idle") desktopNotify(`pi · ${t.name}:${a.name}`, "Ready for input");
					if (a.status === "input") desktopNotify(`pi · ${t.name}:${a.name}`, "Needs your input", true);
				}
				last.set(key, a.status);
				summary.push(`${statusIcon(a.status)} ${a.name}`);
			}
		}
		uiCtx?.ui.setStatus("pi-remote", summary.length ? `remote: ${summary.join(" ")}` : undefined);
	};

	pi.on("session_start", async (_e, ctx) => {
		if (process.env.PI_REMOTE_SESSION) return; // we're a remote agent ourselves
		uiCtx = ctx.hasUI ? ctx : undefined;
		const cfg = loadConfig();
		const every = cfg.watchInterval ?? 5;
		if (!timer && cfg.targets.length && every > 0) {
			timer = setInterval(() => void poll().catch(() => {}), every * 1000);
			void poll().catch(() => {});
		}
	});
	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		timer = undefined;
		if (ownsLock) rmSync(lockFile, { force: true });
		ownsLock = false;
	});

	// ---------- commands ----------
	/** ssh hosts from ~/.ssh/config (no wildcards) */
	function sshHosts(): string[] {
		try {
			const txt = readFileSync(join(homedir(), ".ssh", "config"), "utf8");
			return [...txt.matchAll(/^\s*Host\s+(.+)$/gim)]
				.flatMap((m) => m[1].split(/\s+/))
				.filter((h) => h && !/[*?!]/.test(h));
		} catch {
			return [];
		}
	}

	/** Scan the target for git repos and offer them + their parent folders in a fuzzy multi-select. */
	async function pickFolders(ctx: ExtensionContext, t: Target): Promise<string[] | undefined> {
		ctx.ui.notify(`Scanning ${t.host} for projects…`, "info");
		const r = await ssh(t.host, `${AGENT} scan`, undefined, 60000);
		const repos = r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
		const home = repos.find((p) => p.startsWith("/home/"))?.match(/^\/home\/[^/]+/)?.[0];
		const winHome = repos.find((p) => p.startsWith("/mnt/c/Users/"))?.match(/^\/mnt\/c\/Users\/[^/]+/)?.[0];
		const pretty = (p: string) =>
			home && (p === home || p.startsWith(`${home}/`))
				? `~${p.slice(home.length)}`
				: winHome && (p === winHome || p.startsWith(`${winHome}/`))
					? `C:~${p.slice(winHome.length)}`
					: p;

		// a folder is offered as a "group" when it has >=2 repos directly or one level down
		// (selecting it lists every repo inside as a project)
		const groups = new Map<string, number>();
		for (const repo of repos) {
			const parts = repo.split("/");
			for (const up of [1, 2]) {
				if (parts.length - up < 3) continue;
				const d = parts.slice(0, parts.length - up).join("/");
				if (d === home || d === winHome) continue;
				// a parent whose only content is another group (e.g. source/ → source/repos/) is noise
				groups.set(d, (groups.get(d) ?? 0) + 1);
			}
		}
		const items: FolderItem[] = [];
		const direct = (d: string) => repos.filter((r) => r.startsWith(`${d}/`) && !r.slice(d.length + 1).includes("/")).length;
		for (const [d, n] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
			if (n < 2) continue;
			// skip pass-through parents with no repos of their own and a single child group
			const childGroups = [...groups.keys()].filter((g) => g.startsWith(`${d}/`) && !g.slice(d.length + 1).includes("/"));
			if (!direct(d) && childGroups.length === 1 && groups.get(childGroups[0]) === n) continue;
			items.push({ path: d, label: `${pretty(d)}/`, hint: `${n} repos` });
		}
		for (const repo of repos) items.push({ path: repo, label: pretty(repo) });
		if (!items.length && r.code !== 0) ctx.ui.notify(`Scan failed: ${r.err}`, "warning");

		return ctx.ui.custom<string[] | undefined>(
			folderPicker({ title: `Project folders on ${t.name}`, items, preselected: t.roots }),
			{ blocked: { kind: "question", message: "Pick project folders" } },
		);
	}

	async function addTarget(ctx: ExtensionContext, existing?: Target): Promise<Target | undefined> {
		let host = existing?.host;
		if (!host) {
			const known = sshHosts();
			const OTHER = "other… (type user@host)";
			const pick = known.length ? await ctx.ui.select("SSH host", [...known, OTHER]) : OTHER;
			if (!pick) return;
			host = pick === OTHER ? (await ctx.ui.input("SSH host", "user@host"))?.trim() : pick;
			if (!host) return;
		}
		const name =
			existing?.name ??
			((await ctx.ui.input("Name for this target", host.replace(/[-_]?wsl$/i, "") || host))?.trim() || host);

		const t: Target = { ...(existing ?? {}), name, host, roots: existing?.roots ?? [] };
		ctx.ui.notify(`Connecting to ${host}…`, "info");
		try {
			installed.delete(host);
			await ensureInstalled(t);
		} catch (e) {
			const keep = await ctx.ui.confirm("Could not set up target", `${String((e as Error).message ?? e)}\n\nSave it anyway?`);
			if (!keep) return;
			saveTarget(t);
			return t;
		}
		const roots = await pickFolders(ctx, t);
		if (!roots) return;
		t.roots = roots;
		saveTarget(t);
		ctx.ui.notify(`Saved ${name}: ${roots.length} folder(s)`, "info");
		return t;
	}

	function saveTarget(t: Target) {
		const cfg = loadConfig();
		const i = cfg.targets.findIndex((x) => x.name === t.name);
		if (i >= 0) cfg.targets[i] = t;
		else cfg.targets.push(t);
		saveConfig(cfg);
	}

	async function chooseExisting(ctx: ExtensionContext, title: string, arg: string): Promise<Target | undefined> {
		const cfg = loadConfig();
		if (arg) return cfg.targets.find((t) => t.name === arg) ?? void ctx.ui.notify(`No target ${arg}`, "error");
		if (cfg.targets.length <= 1) return cfg.targets[0] ?? void ctx.ui.notify("No targets yet. Run /remote add", "warning");
		const c = await ctx.ui.select(title, cfg.targets.map((t) => t.name));
		return cfg.targets.find((t) => t.name === c);
	}

	async function editTarget(ctx: ExtensionContext, arg: string) {
		const t = await chooseExisting(ctx, "Edit target", arg);
		if (!t) return;
		const what = await ctx.ui.select(`${t.name} (${t.host})`, [
			"Project folders",
			"SSH host",
			"Rename",
			`Phone notifications (ntfy)${t.ntfy ? `: ${t.ntfy}` : ""}`,
		]);
		if (!what) return;
		if (what === "Project folders") {
			try {
				await ensureInstalled(t);
			} catch (e) {
				return void ctx.ui.notify(`${t.name}: ${(e as Error).message}`, "error");
			}
			const roots = await pickFolders(ctx, t);
			if (!roots) return;
			t.roots = roots;
		} else if (what === "SSH host") {
			const h = (await ctx.ui.input("SSH host", t.host))?.trim();
			if (!h) return;
			t.host = h;
		} else if (what === "Rename") {
			const n = (await ctx.ui.input("New name", t.name))?.trim();
			if (!n || n === t.name) return;
			const cfg = loadConfig();
			cfg.targets = cfg.targets.map((x) => (x.name === t.name ? { ...t, name: n } : x));
			saveConfig(cfg);
			return void ctx.ui.notify(`Renamed to ${n}`, "info");
		} else {
			const u = (await ctx.ui.input("ntfy URL (empty to disable)", t.ntfy ?? "https://ntfy.sh/<long-random-topic>"))?.trim();
			if (u === undefined) return;
			t.ntfy = u || undefined;
		}
		saveTarget(t);
		ctx.ui.notify(`Updated ${t.name}`, "info");
	}

	async function removeTarget(ctx: ExtensionContext, arg: string) {
		const t = await chooseExisting(ctx, "Remove target", arg);
		if (!t) return;
		if (!(await ctx.ui.confirm(`Remove ${t.name}?`, "Running agents on it keep running; you can re-add it later."))) return;
		const cfg = loadConfig();
		cfg.targets = cfg.targets.filter((x) => x.name !== t.name);
		saveConfig(cfg);
		ctx.ui.notify(`Removed ${t.name}`, "info");
	}

	async function pickTarget(ctx: ExtensionContext): Promise<Target | undefined> {
		const cfg = loadConfig();
		if (!cfg.targets.length) return addTarget(ctx);
		if (cfg.targets.length === 1) return cfg.targets[0];
		const ADD = "+ add target…";
		const c = await ctx.ui.select("Target", [...cfg.targets.map((t) => `${t.name}  (${t.host})`), ADD]);
		if (!c) return;
		if (c === ADD) return addTarget(ctx);
		return cfg.targets.find((t) => c.startsWith(`${t.name}  `));
	}

	async function pickAndOpen(ctx: ExtensionContext) {
		const t = await pickTarget(ctx);
		if (!t) return;
		let l: Listing;
		try {
			await ensureInstalled(t);
			l = await list(t);
		} catch (e) {
			ctx.ui.notify(`${t.name}: ${(e as Error).message}`, "error");
			return;
		}
		const options: string[] = [];
		const map = new Map<string, { kind: "run"; a: Agent } | { kind: "new"; dir: string }>();
		for (const a of l.agents) {
			const label = `${statusIcon(a.status)} ${a.name.padEnd(16)} ${a.status.padEnd(8)} ${ago(a.since).padStart(6)}${a.attached ? "  [open]" : ""}   ${shortHome(a.dir)}`;
			options.push(label);
			map.set(label, { kind: "run", a });
		}
		// show projects relative to the configured folder they came from
		const roots = t.roots.map((r) => r.replace(/\/+$/, ""));
		const rel = (dir: string) => {
			for (const r of roots) {
				// "~/code" matches "/home/<user>/code"
				const re = r.startsWith("~/") ? new RegExp(`^/home/[^/]+/${r.slice(2).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`) : undefined;
				const m = re ? dir.match(re) : dir.startsWith(`${r}/`) ? [`${r}/`] : null;
				if (m) return dir.slice(m[0].length);
			}
			return shortHome(dir).replace(/^\/mnt\/c\/Users\/[^/]+/, "C:~");
		};
		for (const dir of l.projects) {
			const label = `+ ${rel(dir)}`;
			options.push(label);
			map.set(label, { kind: "new", dir });
		}
		if (!options.length) {
			ctx.ui.notify(`No projects found in ${t.roots.join(", ")} on ${t.name}`, "warning");
			return;
		}
		const choice = await ctx.ui.select(`${t.name}: running agents / start new (type to filter)`, options);
		if (!choice) return;
		const item = map.get(choice)!;

		let name: string;
		if (item.kind === "run") {
			const act = await ctx.ui.select(item.a.name, ["Open window", "Open here", "Peek", "Kill"]);
			if (!act) return;
			if (act === "Peek") {
				const r = await ssh(t.host, `${AGENT} peek ${sq(item.a.name)} 40`);
				await ctx.ui.editor(`${item.a.name} (read-only peek)`, r.out);
				return;
			}
			if (act === "Kill") {
				if (await ctx.ui.confirm("Kill agent?", `${item.a.name} on ${t.name}`)) {
					await ssh(t.host, `${AGENT} kill ${sq(item.a.name)}`);
					ctx.ui.notify(`Killed ${item.a.name}`, "info");
				}
				return;
			}
			name = item.a.name;
			if (act === "Open here") return attachHere(ctx, t, name);
		} else {
			const modes: Record<string, string> = {
				"New agent": "",
				"New agent in a fresh git worktree (parallel work on same repo)": "worktree",
				"Resume a past session": "resume",
				"Continue last session": "continue",
			};
			const m = await ctx.ui.select(shortHome(item.dir), Object.keys(modes));
			if (m === undefined) return;
			const r = await ssh(t.host, `${AGENT} new ${sq(item.dir)} ${sq(modes[m])} ${sq(t.ntfy ?? "")}`);
			if (r.code !== 0) {
				ctx.ui.notify(`Failed to start: ${r.err}`, "error");
				return;
			}
			name = r.out.trim();
		}
		openWindow(loadConfig(), t, name);
		ctx.ui.notify(`Opened ${t.name}:${name}`, "info");
	}

	pi.registerCommand("remote", {
		description: "Open/start pi agents on remote machines (add, edit, rm, ls)",
		getArgumentCompletions: (prefix) => {
			const [sub, ...rest] = prefix.split(" ");
			if (rest.length && (sub === "edit" || sub === "rm"))
				return loadConfig()
					.targets.filter((t) => t.name.startsWith(rest.join(" ")))
					.map((t) => ({ value: `${sub} ${t.name}`, label: t.name }));
			return ["add", "edit", "rm", "ls"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		},
		handler: async (args, ctx) => {
			const [sub = "", ...rest] = args.trim().split(/\s+/);
			const arg = rest.join(" ");
			if (sub === "add") return void (await addTarget(ctx));
			if (sub === "edit") return void (await editTarget(ctx, arg));
			if (sub === "rm") return void (await removeTarget(ctx, arg));
			if (sub === "ls") {
				const lines: string[] = [];
				for (const t of loadConfig().targets) {
					lines.push(`${t.name} (${t.host})`);
					try {
						await ensureInstalled(t);
						const l = await list(t);
						for (const a of l.agents)
							lines.push(`  ${statusIcon(a.status)} ${a.name}  ${a.status}  ${ago(a.since)}  ${shortHome(a.dir)}`);
						if (!l.agents.length) lines.push("  (no agents)");
					} catch (e) {
						lines.push(`  unreachable: ${(e as Error).message}`);
					}
				}
				ctx.ui.notify(lines.join("\n") || "No targets. Run /remote add", "info");
				return;
			}
			await pickAndOpen(ctx);
		},
	});
}
