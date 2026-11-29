/**
 * models.ts — enhanced /models command with AA coding rank + score
 *
 * Replaces (or supplements) the built-in /model selector by registering
 * /models (plural). Each row shows:
 *   <name>  <provider> · <ctx> · <cost> · 🏅 #rank score
 *
 * Sorted by Artificial Analysis Coding Index when available (best first),
 * then alphabetical. Coding data via ./data.ts (modelgrep sole source — AA
 * retired its API and coding index).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	getKeybindings,
	Input,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	benchScoreColor,
	lookupBenchmark,
	modelgrep,
	prefetchModelData,
	resolveModelsDev,
	setStaleCacheNotifier,
} from "./data.ts";
import { patchOutBuiltinModelCommand } from "./patch-builtin";
import { frameLines, icon, modalOverlayWidth, modalWidth } from "./pretty.ts";

// ─── Pure logic (exported for tests) ─────────────────────────────────────────

export const MODEL_SELECTION_NEXT_KEY = "\x1b[B";
export const MODEL_SELECTION_PREVIOUS_KEY = "\x1b[A";

/** Map Tab-cycle direction to CSI arrows SelectList already recognizes. */
export function modelSelectionCycleKey(direction: "next" | "previous"): string {
	return direction === "next" ? MODEL_SELECTION_NEXT_KEY : MODEL_SELECTION_PREVIOUS_KEY;
}

export function fmtCtx(n: number): string {
	if (!n || n < 1_000) return `${n}`;
	if (n >= 1_000_000) {
		const m = n / 1_000_000;
		return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, "")}M`;
	}
	return `${Math.round(n / 1_000)}k`;
}

export function fmtCost(entry: { cost?: { input?: number; output?: number } } | undefined): string {
	if (!entry?.cost) return "\u2014";
	const i = entry.cost.input ?? 0;
	const o = entry.cost.output ?? 0;
	if (i === 0 && o === 0) return "free";
	return `${i.toFixed(2)}/${o.toFixed(2)}`;
}

/**
 * Map an AA Coding Index (0–100) to a letter grade.
 *
 * Calibrated to the coding scale's real ceiling — the current #1
 * (claude-opus-5) sits at 78, NOT 90+, so a school-style A=90 scale would
 * grade every model F. 12 levels (± sub-bands) give far more resolution than
 * the 5-star bar: a ★★ bucket (50–69) spans D → B−, and the letter tells you
 * where inside the band a model sits. Null/unscored → "—".
 */
export function benchGrade(score: number | null | undefined): string {
	if (score == null) return "—";
	if (score >= 80) return "A+";
	if (score >= 76) return "A";
	if (score >= 73) return "A−";
	if (score >= 70) return "B+";
	if (score >= 67) return "B";
	if (score >= 64) return "B−";
	if (score >= 61) return "C+";
	if (score >= 58) return "C";
	if (score >= 55) return "C−";
	if (score >= 50) return "D";
	return "F";
}

export type ModelDetailColumn = "context" | "pricing" | "score";

export const DEFAULT_MODEL_DETAIL_COLUMNS: readonly ModelDetailColumn[] = ["pricing", "score"];

/**
 * Read the optional metadata-column setting. The default intentionally omits
 * context so pricing and the coding rating remain visible in compact pickers.
 * Invalid/empty configuration falls back to the useful default.
 */
export function getModelDetailColumns(raw = process.env.PI_MODELS_COLUMNS): ModelDetailColumn[] {
	const allowed: readonly ModelDetailColumn[] = ["context", "pricing", "score"];
	const requested = raw
		?.split(",")
		.map((column) => column.trim().toLowerCase())
		.filter((column): column is ModelDetailColumn => allowed.includes(column as ModelDetailColumn));
	const unique = [...new Set(requested)];
	return unique.length > 0 ? unique : [...DEFAULT_MODEL_DETAIL_COLUMNS];
}

export type SortableModel = {
	provider: string;
	id: string;
	name?: string;
	score?: number | null;
	/**
	 * Sort tier. Lower = earlier. Default 0.
	 *  0 = scored (sort by `score` desc)
	 *  1 = benched but unscored (sort by name, between scored and off-catalog)
	 *  2 = off-catalog (no bench entry at all → always last)
	 * The off-catalog tier exists for models like `openrouter/owl-alpha` that
	 * are present in the router but missing from every benchmark source —
	 * they should never interleave with the benched-but-unscored tail.
	 */
	tier?: number;
};

export function sortModels<T extends SortableModel>(models: T[]): T[] {
	return [...models].sort((a, b) => {
		const ta = a.tier ?? 0;
		const tb = b.tier ?? 0;
		if (ta !== tb) return ta - tb;
		if (ta === 0) {
			const sa = a.score ?? -1;
			const sb = b.score ?? -1;
			if (sa !== sb) return sb - sa;
		}
		return (a.name ?? a.id).localeCompare(b.name ?? b.id);
	});
}

/** Lowercase and strip all non-alphanumerics: "glm-5.2" → "glm52". */
export function normalizeModelText(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// ─── Picker layout ───────────────────────────────────────────────────────────

/**
 * Historical cap on the model-label column. Frames too narrow to widen it keep
 * the layout they always had: long labels truncate, metadata stays put.
 */
export const MIN_MODEL_PRIMARY_COLUMN_WIDTH = 40;

/**
 * pi-tui's SelectList only renders an item's description while more than 10
 * columns remain after the label column, so never leave it fewer than that.
 */
const MIN_DESCRIPTION_COLUMN_WIDTH = 11;

/** SelectList overhead outside both columns: 2 label-prefix cols + 2 safety. */
const LABEL_COLUMN_OVERHEAD = 4;

/**
 * Width of the picker's model-label column for a frame `innerWidth` cols wide.
 *
 * Grows with the widest label instead of stopping at a fixed 40 cols — real
 * router ids run to ~75 chars (`routeway/qwen3.5-27b-claude-4.6-opus-
 * reasoning-distilled-derestricted-lite`) and were cut mid-name even on a
 * 200-col terminal. The growth is bounded by what the frame can spare so the
 * configured metadata (pricing · coding score) always stays visible: the widest
 * description keeps its columns plus SelectList's 2-col gap and 2-col
 * prefix/safety slack. On frames too narrow for even that, the legacy 40-col
 * floor applies and SelectList re-clamps to the rendered width — and, on very
 * narrow frames, drops the description exactly as before.
 */
export function modelPrimaryColumnWidth(
	widestLabel: number,
	widestDescription: number,
	innerWidth: number,
): number {
	const forDescription = Math.max(widestDescription, MIN_DESCRIPTION_COLUMN_WIDTH);
	const cap = Math.max(
		MIN_MODEL_PRIMARY_COLUMN_WIDTH,
		innerWidth - LABEL_COLUMN_OVERHEAD - forDescription,
	);
	return Math.max(1, Math.min(widestLabel + 2, cap));
}

// ─── Thinking level control ──────────────────────────────────────────────────

/**
 * Canonical thinking levels, ascending. Shift+←/→ in the picker steps through this
 * list; pi.setThinkingLevel() clamps to what the active model actually supports,
 * so visiting an unsupported rung is harmless (it lands on the nearest allowed).
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/**
 * Step the thinking level one notch. `dir` is -1 (←) or +1 (→). Clamps at the
 * ends (no wraparound) so ← at "off" stays "off" and → at "max" stays "max".
 * Unknown input falls back to "medium" as a neutral midpoint.
 */
export function stepThinkingLevel(current: string, dir: -1 | 1): ThinkingLevelName {
	const idx = THINKING_LEVELS.indexOf(current as ThinkingLevelName);
	const base = idx === -1 ? THINKING_LEVELS.indexOf("medium") : idx;
	const next = Math.min(THINKING_LEVELS.length - 1, Math.max(0, base + dir));
	return THINKING_LEVELS[next] as ThinkingLevelName;
}

/**
 * Move one effective notch in a direction after the host clamps unsupported
 * levels. Keeps trying farther rungs until the model's resolved level changes.
 */
export function stepEffectiveThinkingLevel(
	current: string,
	dir: -1 | 1,
	apply: (level: ThinkingLevelName) => string,
): ThinkingLevelName {
	let candidate = stepThinkingLevel(current, dir);
	while (candidate !== current) {
		const effective = apply(candidate) as ThinkingLevelName;
		if (effective !== current) return effective;
		const farther = stepThinkingLevel(candidate, dir);
		if (farther === candidate) break;
		candidate = farther;
	}
	return current as ThinkingLevelName;
}

export type ModelSearchLookup = {
	/** Coding local rank per item value (ranked models only). */
	rankByValue: Map<string, number>;
	/** Clean haystack per value: `${id} ${name ?? ""}` (no ANSI, no rank cell). */
	searchTextByValue: Map<string, string>;
	/** normalizeModelText(haystack) per value — for family+version substring matches. */
	normalizedByValue: Map<string, string>;
};

/**
 * Filter+order picker items for a search query.
 *  - "" → all items unchanged.
 *  - digits-only → items whose coding rank equals the number, followed by
 *    normalized-substring matches ("52" ⊂ "glm52") rank-sorted.
 *  - otherwise → normalized-substring matches first (rank-sorted), then
 *    fuzzy matches over the clean haystack (rank-sorted, stable), deduped.
 */
export function filterModelItems<T extends { value: string }>(
	items: T[],
	query: string,
	lookup: ModelSearchLookup,
): T[] {
	const q = query.trim();
	if (q.length === 0) return items;

	const rankSort = (arr: T[]): T[] => {
		return arr
			.map((it, i) => ({ it, i }))
			.sort((a, b) => {
				const ra = lookup.rankByValue.get(a.it.value) ?? Infinity;
				const rb = lookup.rankByValue.get(b.it.value) ?? Infinity;
				if (ra !== rb) return ra - rb;
				return a.i - b.i;
			})
			.map(({ it }) => it);
	};

	const nq = normalizeModelText(q);
	const subMatches =
		nq.length > 0
			? items.filter((it) => (lookup.normalizedByValue.get(it.value) ?? "").includes(nq))
			: [];

	if (/^\d+$/.test(q)) {
		const wanted = Number(q);
		const rankMatches = items.filter((it) => lookup.rankByValue.get(it.value) === wanted);
		const rankValues = new Set(rankMatches.map((it) => it.value));
		const extraSub = rankSort(subMatches).filter((it) => !rankValues.has(it.value));
		return [...rankMatches, ...extraSub];
	}

	const fuzzy = fuzzyFilter(items, q, (it) => lookup.searchTextByValue.get(it.value) ?? "");
	const subValues = new Set(subMatches.map((it) => it.value));
	const extraFuzzy = rankSort(fuzzy).filter((it) => !subValues.has(it.value));
	return [...rankSort(subMatches), ...extraFuzzy];
}

async function showEnhancedPicker(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	// Mirror the built-in /model selector, which calls refresh() then awaits
	// getAvailable() (see model-selector.js). Without refresh(), this extension
	// reads whatever `this.models` was last loaded into — which, depending on
	// extension load order vs oauth/auth resolution, can omit oauth providers
	// whose models were registered as built-ins but resolved after the last
	// load (notably `openai-codex`). refresh() rebuilds the model list
	// (resetOAuthProviders → loadModels → re-apply registered providers)
	// so oauth-backed codex models reappear, exactly as the built-in does.
	//
	// The public ExtensionContext type narrows modelRegistry to a sync
	// getAvailable() only; at runtime ctx.modelRegistry is the full
	// ModelRegistry instance (verified in runner.js) with refresh() and an
	// async-capable getAvailable(). Reach through the narrowed type.
	// Surface the stale-cache fallback once per session instead of only in the
	// console — data.ts has no UI access, so the notifier is injected from here.
	setStaleCacheNotifier((label) => {
		ctx.ui.notify(`${label} fetch failed — showing stale cached data`, "warning");
	});

	type AvailableModels = ReturnType<typeof ctx.modelRegistry.getAvailable>;
	const registry = ctx.modelRegistry as unknown as {
		refresh?: () => void;
		getAvailable(): AvailableModels | Promise<AvailableModels>;
	};
	registry.refresh?.();
	const available = await registry.getAvailable();
	if (available.length === 0) {
		ctx.ui.notify("No models with configured auth.", "warning");
		return;
	}

	// Populate or refresh the model data caches. On a fresh install where
	// cache files don't exist yet, await the fetch so rows don't come back
	// unscored. If cached data already exists, trigger a background refresh
	// (stale-while-revalidate) and open the picker immediately with zero latency.
	if (modelgrep.getCached().length === 0) {
		await prefetchModelData();
	} else {
		void prefetchModelData();
	}

	const current = ctx.model;

	// Build items with benchmark data
	type Row = {
		m: (typeof available)[number];
		dev: ReturnType<typeof resolveModelsDev>;
		bench: ReturnType<typeof lookupBenchmark>;
		// Rank among the user's *available* models, not the global catalog.
		localRank: number | null;
		// Sort tier: 0 scored, 1 benched-but-unscored, 2 off-catalog.
		tier: 0 | 1 | 2;
	};
	const rows: Row[] = available.map((m) => {
		const bench = lookupBenchmark(m.id);
		const tier = !bench
			? 2 // off-catalog → absolute bottom (no rank)
			: bench.overallScore == null
				? 1 // benched, unscored → middle
				: 0; // scored → top
		return {
			m,
			// modelgrep first; registered Pi model fills cost/ctx for private gateways
			dev: resolveModelsDev(m.provider, m.id, m),
			bench,
			localRank: null,
			tier,
		};
	});

	// Mirror sortModels() — score-desc within tier 0, name-asc otherwise.
	rows.sort((a, b) => {
		const ta = a.tier;
		const tb = b.tier;
		if (ta !== tb) return ta - tb;
		if (ta === 0) {
			const sa = a.bench?.overallScore ?? -1;
			const sb = b.bench?.overallScore ?? -1;
			if (sa !== sb) return sb - sa;
		}
		return (a.m.name ?? a.m.id).localeCompare(b.m.name ?? b.m.id);
	});

	// Local rank = position among scored available models (best pickable = #1).
	let localRank = 0;
	for (const r of rows) if (r.bench) r.localRank = ++localRank;

	// Show all models (no deduplication)
	const dedupedRows = rows;

	// items built inside the custom() factory so we have theme access for colors

	const result = await ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) => {
			const accent = "accent";

			// Find max rank width across all benchmarked rows for # padding
			const maxRankWidth = Math.max(
				...dedupedRows.map((r) => (r.localRank ? String(r.localRank).length : 0)),
				1,
			);

			// Mute low-info parts (separators, padding, #, ☆) so the actual values pop.
			const mute = (s: string) => theme.fg("muted", s);
			const sep = mute(" · ");

			// Track rank per item value so fuzzy results can prioritize ranked models.
			const rankByValue = new Map<string, number>();
			for (const { m, localRank } of dedupedRows) {
				if (localRank) rankByValue.set(`${m.provider}/${m.id}`, localRank);
			}

			// Clean search haystacks — labels are ANSI-laden and carry the rank cell,
			// so matching runs against raw id+name instead (see filterModelItems).
			const searchTextByValue = new Map<string, string>();
			const normalizedByValue = new Map<string, string>();
			for (const { m } of dedupedRows) {
				const value = `${m.provider}/${m.id}`;
				const text = `${m.provider} ${m.id} ${m.name ?? ""}`;
				searchTextByValue.set(value, text);
				normalizedByValue.set(value, normalizeModelText(text));
			}

			const detailColumns = getModelDetailColumns();

			const items: SelectItem[] = dedupedRows.map(({ m, dev, bench, localRank }) => {
				const isCurrent = current && m.provider === current.provider && m.id === current.id;

				// Label: marker + rank cell + accent-colored model name.
				// Ranked models show muted '#' + colored rank. Unranked (no
				// modelgrep entry) show a muted em-dash sized to the rank
				// column, so the model name aligns across rows.
				const marker = isCurrent ? theme.fg(accent, "▶") : " ";
				let rankPrefix: string;
				if (localRank) {
					const rankStr = String(localRank).padEnd(maxRankWidth);
					// Color rank by the model's bench score (same scale as ⚡score),
					// not by list position — keeps the two colors consistent.
					const rankColor = benchScoreColor(bench?.overallScore);
					rankPrefix = mute("#") + theme.fg(rankColor, rankStr);
				} else {
					// Width = "#" + maxRankWidth chars (e.g. "#   " or "#——" for 2-digit ranks).
					const dash = "—".padEnd(maxRankWidth, " ");
					rankPrefix = mute("#") + mute(dash);
				}
				// Label: marker + rank cell + muted provider + accent-colored model id.
				// The provider is the routing provider (openrouter/cc/ds/…), which
				// matters — the same model id is often served by several providers.
				const providerColored = mute(`${m.provider}/`);
				const idColored = theme.fg(accent, m.id);
				const label = `${marker} ${rankPrefix} ${providerColored}${idColored}`;

				// Description fields are configurable with PI_MODELS_COLUMNS.
				// Default: pricing · coding score + letter grade.
				const ctxRaw = fmtCtx(dev?.limit?.context ?? 0);
				const ctxStr = mute(ctxRaw.padStart(4));
				const rawCost = fmtCost(dev);
				let costSeg: string;
				if (rawCost === "—") {
					costSeg = theme.fg("dim", "—".padEnd(10));
				} else if (rawCost === "free") {
					costSeg = mute("free".padEnd(10));
				} else {
					costSeg = theme.fg("success", rawCost.padEnd(10));
				}
				let benchSeg = "";
				if (bench) {
					const score = bench.overallScore ?? "?";
					const s = bench.overallScore;
					const scoreColor = benchScoreColor(s);
					const grade = benchGrade(s);
					const gradeColored = s == null ? mute(grade) : theme.fg(scoreColor, grade);
					benchSeg = `⚡${theme.fg(scoreColor, String(score))} ${gradeColored}`;
				}
				const detailParts = detailColumns.map((column) => {
					switch (column) {
						case "context":
							return ctxStr;
						case "pricing":
							return costSeg;
						case "score":
							return benchSeg;
					}
				});
				const desc = detailParts.filter(Boolean).join(sep);

				return {
					value: `${m.provider}/${m.id}`,
					label,
					description: desc,
				};
			});

			const currentIdx = current
				? items.findIndex((it) => it.value === `${current.provider}/${current.id}`)
				: 0;

			// Model-label column width. It must fit long provider/model ids, yet pi-tui
			// hides the description entirely once fewer than 10 columns remain after it,
			// so the configured metadata keeps first claim on the row. See
			// modelPrimaryColumnWidth() — the column tracks the rendered frame width,
			// which is why it's recomputed per render instead of fixed here.
			const widestLabel = items.reduce((w, it) => Math.max(w, visibleWidth(it.label)), 0);
			const widestDescription = items.reduce(
				(w, it) => Math.max(w, visibleWidth(it.description ?? "")),
				0,
			);

			const search = new Input();
			const list = new SelectList(
				items,
				Math.min(items.length, 14),
				{
					selectedPrefix: (t) => theme.fg(accent, t),
					selectedText: (t) => theme.fg(accent, t),
					description: (t) => t, // raw — per-segment colors set in items.map
					scrollInfo: (t) => theme.fg("dim", t),
					noMatch: (t) => theme.fg("warning", t),
				},
				// Seed only — recalculated for the real frame width before every render
				// (setPrimaryColumnWidth below). SelectList clamps the column to the width
				// it is handed, so one fixed value cannot serve narrow and wide frames.
				{
					minPrimaryColumnWidth: MIN_MODEL_PRIMARY_COLUMN_WIDTH,
					maxPrimaryColumnWidth: MIN_MODEL_PRIMARY_COLUMN_WIDTH,
				},
			);
			if (currentIdx >= 0) list.setSelectedIndex(currentIdx);

			/** Recompute the label column for the frame width about to be rendered. */
			const setPrimaryColumnWidth = (innerWidth: number): void => {
				const width = modelPrimaryColumnWidth(widestLabel, widestDescription, innerWidth);
				// SelectList keeps its layout private; widen it through the same runtime
				// cast this picker already uses for its other internals. If a future
				// pi-tui renames or copies that field, fall back to the seeded value —
				// i.e. the fixed 40-col column — instead of throwing mid-render.
				const layout = (list as unknown as { layout?: SelectListLayoutOptions }).layout;
				if (!layout) return;
				layout.minPrimaryColumnWidth = width;
				layout.maxPrimaryColumnWidth = width;
			};

			const listMaxVisible = Math.min(items.length, 14);
			const highlightSelectedRow = (width: number): string[] => {
				const rendered = list.render(width);
				const internal = list as unknown as {
					filteredItems: SelectItem[];
					selectedIndex: number;
				};
				if (internal.filteredItems.length === 0) return rendered;

				const startIndex = Math.max(
					0,
					Math.min(
						internal.selectedIndex - Math.floor(listMaxVisible / 2),
						internal.filteredItems.length - listMaxVisible,
					),
				);
				const rowIndex = internal.selectedIndex - startIndex;
				const line = rendered[rowIndex];
				if (line === undefined) return rendered;

				const sentinel = "\x00";
				const bgOpen = theme.bg("selectedBg", sentinel).split(sentinel)[0] ?? "";
				const reasserted = line.replace(/\x1b\[([0-9;]*)m/g, (seq, params: string) =>
					params === "0" || params.split(";").includes("49") ? `${seq}${bgOpen}` : seq,
				);
				const padding = " ".repeat(Math.max(0, width - visibleWidth(line)));
				rendered[rowIndex] = theme.bg("selectedBg", `${reasserted}${padding}`);
				return rendered;
			};
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(null);
			search.onEscape = () => done(null);

			const applyFuzzy = (query: string) => {
				const internal = list as unknown as {
					items: SelectItem[];
					filteredItems: SelectItem[];
					selectedIndex: number;
					invalidate(): void;
				};
				const next = filterModelItems(internal.items, query, {
					rankByValue,
					searchTextByValue,
					normalizedByValue,
				});
				internal.filteredItems = next;
				internal.selectedIndex = 0;
				internal.invalidate();
			};

			// Live thinking-level readout. Shift+←/→ mutates the session immediately via
			// pi.setThinkingLevel(); we mirror pi.getThinkingLevel() so the header
			// reflects the clamped result (model may not support every rung).
			//
			// `local` shadows the level so the header updates even on builds/contexts
			// where pi.getThinkingLevel() lags or is unavailable inside the overlay.
			// We seed it from the getter, then advance it in lock-step with each
			// setThinkingLevel() call and reconcile back to the getter when present.
			let localLevel: string = pi.getThinkingLevel?.() ?? "";
			const thinkLine = () => {
				const live = pi.getThinkingLevel?.();
				const resolved = live ?? localLevel;
				const label = resolved || "—";
				const coloredLabel = resolved
					? theme.getThinkingBorderColor(resolved)(label)
					: theme.fg("dim", label);
				return (
					theme.fg("muted", "Thinking: ") + coloredLabel + theme.fg("dim", "  (shift+←/→ adjust)")
				);
			};

			return {
				render(w: number) {
					const mw = modalWidth(w);
					const inner = mw - 4; // CHROME = 2 border + 2 padding
					setPrimaryColumnWidth(inner);
					const detailHeader = detailColumns
						.map((column) =>
							column === "context"
								? "context"
								: column === "pricing"
									? "pricing"
									: "coding rank & score (AA)",
						)
						.join(" · ");
					const lines: string[] = [
						theme.fg(accent, theme.bold(`${icon("picker.model")}  Select model`)),
						theme.fg("dim", `${detailHeader} · modelgrep`),
						thinkLine(),
						theme.fg("muted", "Search:"),
						...search.render(inner),
						...highlightSelectedRow(inner),
						theme.fg(
							"dim",
							"fuzzy search · ↑↓/tab navigate · shift+←/→ thinking · enter select · esc cancel",
						),
					];
					return frameLines({
						width: mw,
						lines,
						color: (s) => theme.fg(accent, s),
						bg: (s) => theme.bg("customMessageBg", s),
					});
				},
				invalidate() {
					list.invalidate();
					search.invalidate();
				},
				handleInput(data: string) {
					// Detect keys via pi-tui's own parser — the same recognition
					// SelectList uses. Arrows arrive as named keys ("up"/"down"),
					// not raw escape sequences, so string-equality checks fail.
					// Honor user keybindings.json (e.g. ctrl+p/ctrl+n remapped onto
					// tui.select.up/down). matchesKey against literal "up"/"down" would
					// ignore those remaps and let the keys fall through to search.
					const kb = getKeybindings();
					const cyclesNext = kb.matches(data, "tui.input.tab");
					const cyclesPrevious = matchesKey(data, "shift+tab");
					const listInput = cyclesNext
						? modelSelectionCycleKey("next")
						: cyclesPrevious
							? modelSelectionCycleKey("previous")
							: data;
					const isNav =
						cyclesNext ||
						cyclesPrevious ||
						kb.matches(data, "tui.select.up") ||
						kb.matches(data, "tui.select.down");
					// Shift+←/→ tunes the ACTIVE session model's thinking level without
					// stealing plain ←/→ cursor movement from search. setThinkingLevel clamps
					// to model capability, so unsupported rungs land on the nearest allowed.
					let dir: -1 | 1 | 0 = 0;
					if (matchesKey(data, Key.shift(Key.left))) dir = -1;
					else if (matchesKey(data, Key.shift(Key.right))) dir = 1;
					if (dir !== 0) {
						const cur = pi.getThinkingLevel?.() || localLevel || "medium";
						localLevel = stepEffectiveThinkingLevel(cur, dir, (candidate) => {
							// Host runtime accepts "max" (see host CHANGELOG) but the bundled
							// ExtensionAPI types still cap at "xhigh"; drop the cast once the
							// pi-coding-agent types ship "max".
							pi.setThinkingLevel(candidate as Parameters<typeof pi.setThinkingLevel>[0]);
							return pi.getThinkingLevel();
						});
						// setThinkingLevel doesn't repaint this overlay, so force a render
						// now — otherwise the header shows a stale level until the next key.
						tui.requestRender();
						return;
					} else if (isNav || matchesKey(data, "enter")) {
						list.handleInput?.(listInput);
					} else if (matchesKey(data, "escape")) {
						done(null);
					} else {
						search.handleInput?.(data);
						applyFuzzy(search.getValue?.() ?? "");
					}
					list.invalidate();
				},
			};
		},
		{
			overlay: true,
			// pi-tui renders the overlay at min(80, terminal) unless asked otherwise,
			// so without this the modal could never exceed 76 cols. The host clamps
			// the value to the terminal width (see modalOverlayWidth).
			overlayOptions: { width: modalOverlayWidth() },
		},
	);

	if (!result) return;

	// Apply selection
	const [provider, ...rest] = result.split("/");
	const id = rest.join("/");
	const picked = available.find((m) => m.provider === provider && m.id === id);
	if (!picked) {
		ctx.ui.notify(`Model not found: ${result}`, "error");
		return;
	}
	const ok = await pi.setModel(picked);
	if (ok) ctx.ui.notify(`Switched to ${picked.name ?? picked.id}`, "info");
	else ctx.ui.notify(`Failed to switch to ${picked.id}`, "error");
}

export default function modelPickerExtension(pi: ExtensionAPI) {
	// Remove Pi's built-in /model so only the enhanced /models picker remains.
	// Self-healing: re-applies on every load, so a Pi upgrade can't restore it.
	patchOutBuiltinModelCommand();

	const handler = async (_args: unknown, ctx: ExtensionContext) => {
		await showEnhancedPicker(pi, ctx);
	};
	pi.registerCommand("models", {
		description: "Enhanced model picker — shows AA coding rank + score",
		handler,
	});

	// The `app.model.select` key (default ctrl+l) is routed by patchOutBuiltin
	// to run `/models` instead of Pi's stock selector. We deliberately do NOT
	// registerShortcut here: ctrl+l is a built-in key, so an extension shortcut
	// on it triggers the host's "conflict" diagnostic. Patching the host action
	// keeps the key working, honors any remap, and shows no warning.
}
