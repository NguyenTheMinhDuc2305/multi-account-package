/**
 * Usage thresholds split by window kind. Pure.
 *
 * An account note may set three values (percent 1–100, or "off"):
 *   usageThreshold         general: the fallback for both kinds (and for windows of unknown kind)
 *   usageThresholdSession  5-hour (session) windows
 *   usageThresholdWeekly   7-day windows, including model weeklies such as "7d Opus" / "7d Sonnet"
 * A missing kind value inherits the general one; a missing general value is DEFAULT_USAGE_THRESHOLD.
 */
export const DEFAULT_USAGE_THRESHOLD = 85;

export type ThresholdValue = number | "off";
export type WindowKind = "session" | "weekly" | "other";
/** The two kinds a threshold can be set for. */
export type ThresholdKind = Exclude<WindowKind, "other">;
export const THRESHOLD_KINDS: readonly ThresholdKind[] = ["session", "weekly"];

export interface ThresholdNote {
	usageThreshold?: ThresholdValue;
	usageThresholdSession?: ThresholdValue;
	usageThresholdWeekly?: ThresholdValue;
}

export const KIND_FIELD = { session: "usageThresholdSession", weekly: "usageThresholdWeekly" } as const satisfies Record<ThresholdKind, keyof ThresholdNote>;

export const validThreshold = (v: unknown): v is ThresholdValue => v === "off" || (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 100);

/**
 * Kind of a usage window from its label (usage.ts: "5h session", "7d weekly", "7d Opus", "7d Sonnet").
 * Hour windows ("5h …", "session") are session windows; day windows ("7d …", "weekly", "7-day") are weekly
 * windows, model-specific ones included. Anything else is "other" and uses the general threshold.
 */
export function windowKind(label: string): WindowKind {
	const l = label.trim().toLowerCase();
	if (/^\d+(\.\d+)?\s*h\b/.test(l) || /\bsession\b/.test(l) || /\b\d+[- ]?hours?\b/.test(l)) return "session";
	if (/^\d+\s*d\b/.test(l) || /\bweek(ly)?\b/.test(l) || /\b\d+[- ]?days?\b/.test(l)) return "weekly";
	return "other";
}

export type ThresholdSource = "own" | "general" | "default";
export interface EffectiveThreshold {
	value: ThresholdValue;
	/** own = set for this kind; general = the account's general value; default = DEFAULT_USAGE_THRESHOLD. */
	source: ThresholdSource;
}

/** Threshold that applies to a window kind, and where it comes from. */
export function effectiveThreshold(note: ThresholdNote | undefined, kind: WindowKind): EffectiveThreshold {
	const own = kind === "other" ? undefined : note?.[KIND_FIELD[kind]];
	if (own !== undefined) return { value: own, source: "own" };
	if (note?.usageThreshold !== undefined) return { value: note.usageThreshold, source: "general" };
	return { value: DEFAULT_USAGE_THRESHOLD, source: "default" };
}

/** Old callers pass a bare general value; new ones the account note. */
export const asNote = (t: ThresholdNote | ThresholdValue | undefined): ThresholdNote | undefined =>
	t === undefined ? undefined : typeof t === "object" ? t : { usageThreshold: t };

const valueText = (v: ThresholdValue) => (v === "off" ? "off" : `${v}%`);
const sourceText: Record<ThresholdSource, string> = { own: "set", general: "from general", default: "default" };

/** "session 70% (set) · weekly 85% (default)" — both kinds with their source. */
export function thresholdDetail(note: ThresholdNote | undefined): string {
	return THRESHOLD_KINDS.map((k) => {
		const e = effectiveThreshold(note, k);
		return `${k} ${valueText(e.value)} (${sourceText[e.source]})`;
	}).join(" \u00b7 ");
}

/**
 * Short form for lists, only when something is set: "threshold 90%" (general only, as before),
 * otherwise "threshold session 70% · weekly 90%". Undefined when nothing is set.
 */
export function thresholdShort(note: ThresholdNote | undefined): string | undefined {
	if (!note) return undefined;
	const kindSet = THRESHOLD_KINDS.some((k) => note[KIND_FIELD[k]] !== undefined);
	if (!kindSet) return note.usageThreshold === undefined ? undefined : `threshold ${valueText(note.usageThreshold)}`;
	return `threshold ${THRESHOLD_KINDS.map((k) => `${k} ${valueText(effectiveThreshold(note, k).value)}`).join(" \u00b7 ")}`;
}

/** Window label without its kind word, for "weekly 7d 72%" style text: "7d weekly" → "7d", "5h session" → "5h". */
export function shortWindowLabel(label: string): string {
	const short = label.replace(/\b(session|weekly)\b/gi, "").replace(/\s+/g, " ").trim();
	return short || label;
}
