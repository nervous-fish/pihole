/**
 * Fuzzy multi-select folder picker for ctx.ui.custom().
 *   type to filter · ↑↓ move · space toggle · tab toggle + move · enter confirm · esc cancel
 * If nothing is ticked on enter, the highlighted row is used. If the filter looks like a path
 * (starts with / or ~) and matches nothing, enter adds it as a custom path.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	type Component,
	type Focusable,
	fuzzyFilter,
	type KeybindingsManager,
	matchesKey,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";

/** plain chars, pasted text, or Kitty CSI-u encoded printable keys */
function printable(data: string): string | undefined {
	if (!data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) return data;
	return decodePrintableKey(data);
}

export type FolderItem = { path: string; label: string; hint?: string };

export function folderPicker(opts: { title: string; items: FolderItem[]; preselected?: string[]; maxVisible?: number }) {
	return (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (r: string[] | undefined) => void) => {
		const items = opts.items;
		const picked = new Set(opts.preselected ?? []);
		const maxVisible = opts.maxVisible ?? 14;
		let query = "";
		let filtered = items;
		let sel = 0;

		const refilter = () => {
			filtered = query.trim() ? fuzzyFilter(items, query, (i) => i.label) : items;
			sel = Math.min(sel, Math.max(0, filtered.length - 1));
		};
		const looksLikePath = () => /^[~/]/.test(query.trim());
		const toggle = (p: string) => (picked.has(p) ? picked.delete(p) : picked.add(p));

		const comp: Component & Focusable & { capturesViewportInput: boolean } = {
			focused: false,
			capturesViewportInput: true,
			invalidate() {},
			render(width: number): string[] {
				const out: string[] = [];
				const border = theme.fg("accent", "─".repeat(Math.max(1, width)));
				out.push(border);
				out.push(
					truncateToWidth(
						`${theme.fg("accent", theme.bold(opts.title))}  ${theme.fg("dim", `${picked.size} selected`)}`,
						width,
					),
				);
				const cursor = comp.focused ? CURSOR_MARKER : "";
				out.push(truncateToWidth(`${theme.fg("accent", "› ")}${query}${cursor}${query ? "" : theme.fg("dim", "type to filter, or a path like ~/code")}`, width));

				const start = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), filtered.length - maxVisible));
				const end = Math.min(filtered.length, start + maxVisible);
				if (!filtered.length) {
					out.push(
						looksLikePath()
							? theme.fg("warning", `  enter → add custom path ${query.trim()}`)
							: theme.fg("warning", "  no match"),
					);
				}
				for (let i = start; i < end; i++) {
					const it = filtered[i];
					const box = picked.has(it.path) ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
					const arrow = i === sel ? theme.fg("accent", "→ ") : "  ";
					const label = i === sel ? theme.fg("accent", it.label) : it.label;
					const hint = it.hint ? `  ${theme.fg("dim", it.hint)}` : "";
					out.push(truncateToWidth(`${arrow}${box} ${label}${hint}`, width));
				}
				if (filtered.length > maxVisible) out.push(theme.fg("dim", `  (${sel + 1}/${filtered.length})`));
				const extra = [...picked].filter((p) => !items.some((i) => i.path === p));
				if (extra.length) out.push(truncateToWidth(theme.fg("dim", `  + custom: ${extra.join(", ")}`), width));
				out.push(theme.fg("dim", truncateToWidth("↑↓ move · space toggle · tab toggle+next · enter confirm · esc cancel", width)));
				out.push(border);
				return out;
			},
			handleInput(data: string): void {
				if (kb.matches(data, "tui.select.cancel")) {
					done(undefined);
					return;
				}
				if (kb.matches(data, "tui.select.up")) {
					if (filtered.length) sel = (sel - 1 + filtered.length) % filtered.length;
				} else if (kb.matches(data, "tui.select.down")) {
					if (filtered.length) sel = (sel + 1) % filtered.length;
				} else if (kb.matches(data, "tui.select.pageUp")) {
					sel = Math.max(0, sel - maxVisible);
				} else if (kb.matches(data, "tui.select.pageDown")) {
					sel = Math.min(Math.max(0, filtered.length - 1), sel + maxVisible);
				} else if (matchesKey(data, "tab")) {
					if (filtered[sel]) {
						toggle(filtered[sel].path);
						if (filtered.length) sel = (sel + 1) % filtered.length;
					}
				} else if (matchesKey(data, "space") && filtered[sel] && !looksLikePath() && !(query && !filtered.length)) {
					toggle(filtered[sel].path);
				} else if (kb.matches(data, "tui.select.confirm")) {
					if (!filtered.length && looksLikePath()) {
						picked.add(query.trim().replace(/\/+$/, ""));
						query = "";
						refilter();
					} else {
						if (!picked.size && filtered[sel]) picked.add(filtered[sel].path);
						done([...picked]);
						return;
					}
				} else if (matchesKey(data, "backspace")) {
					query = query.slice(0, -1);
					refilter();
				} else if (matchesKey(data, "ctrl+u")) {
					query = "";
					refilter();
				} else if (printable(data) !== undefined) {
					query += printable(data);
					sel = 0;
					refilter();
				} else {
					return;
				}
				tui.requestRender();
			},
		};
		return comp;
	};
}
