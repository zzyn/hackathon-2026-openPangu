/**
 * 通用小工具：读取未知 JSON、复刻 Python 的数值格式化、纯日期运算。
 *
 * 数值格式化需要与 Python 版逐字一致（方案文字、预算公式会展示给用户，也用于与 Python 版比对）。
 */

/** 读取未知 JSON 值上的一个字段；不是对象或没有该字段时返回 undefined。 */
// 这里就是 JSON 的解析边界：调用方拿到后立即用 typeof / Array.isArray 收窄，不再往外传
// oxlint-disable-next-line quality/no-unknown-returns
export function prop(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	return Object.entries(value).find(([k]) => k === key)?.[1];
}

export function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function errorMessage(error: unknown): string {
	if (typeof error === "object" && error !== null && "message" in error) {
		return String(error.message);
	}
	return String(error);
}

/** Python 的 round(x)：四舍六入、五取偶（银行家舍入）。 */
export function pyRound(x: number): number {
	const floor = Math.floor(x);
	const diff = x - floor;
	if (diff < 0.5) {
		return floor;
	}
	if (diff > 0.5) {
		return floor + 1;
	}
	return floor % 2 === 0 ? floor : floor + 1;
}

/** Python 的 round(x, 2)。 */
export function pyRound2(x: number): number {
	return Number(x.toFixed(2));
}

/** Python 的 f"{x:g}"：最多 6 位有效数字，去掉末尾的 0。 */
export function fmtG(x: number): string {
	const s = x.toPrecision(6);
	if (s.includes("e")) {
		const [mantissa = "", exp = ""] = s.split("e");
		const m = mantissa.includes(".") ? mantissa.replace(/\.?0+$/, "") : mantissa;
		const sign = exp.startsWith("-") ? "-" : "+";
		return `${m}e${sign}${exp.replace(/^[+-]/, "").padStart(2, "0")}`;
	}
	return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** Python 打印 float 的写法：4.0 → "4.0"，4.5 → "4.5"。 */
export function pyFloat(x: number): string {
	return Number.isInteger(x) ? x.toFixed(1) : String(x);
}

// ---------------------------------------------------------------- 纯日期（YYYY-MM-DD，按 UTC 计算避免时区偏移）

const DAY_MS = 86_400_000;

/** 合法的日历日期才返回时间戳（UTC 零点），否则 undefined。 */
export function dateValue(year: number, month: number, day: number): number | undefined {
	const t = Date.UTC(year, month - 1, day);
	const d = new Date(t);
	if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
		return undefined;
	}
	return t;
}

export function parseIsoDate(value: string): number | undefined {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!m) {
		return undefined;
	}
	return dateValue(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function isoDate(t: number): string {
	return new Date(t).toISOString().slice(0, 10);
}

export function addDays(t: number, days: number): number {
	return t + days * DAY_MS;
}

export function daysBetween(from: number, to: number): number {
	return Math.round((to - from) / DAY_MS);
}

/** 与 Python date.weekday() 一致：周一 = 0 … 周日 = 6。 */
export function weekday(t: number): number {
	return (new Date(t).getUTCDay() + 6) % 7;
}

export const WEEKDAY_CN = "一二三四五六日";

/** 北京时间的今天（Worker 运行在 UTC）。 */
export function todayInChina(): number {
	const now = new Date(Date.now() + 8 * 3_600_000);
	return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

// ---------------------------------------------------------------- Python 语义补充

/** Python 的 ValueError / TypeError：工具层会转成「参数不正确：…」回填给模型。 */
export class PyValueError extends Error {}

/** Python 的 round(x, 1)。 */
export function pyRound1(x: number): number {
	return Number(x.toFixed(1));
}

/** Python 的 round(x, -1)：取整到十位，五取偶。 */
export function pyRoundTens(x: number): number {
	return pyRound(x / 10) * 10;
}

/** Python 的 f"{x:.1f}"。 */
export function fixed1(x: number): string {
	return x.toFixed(1);
}

/** Python 的真值判断：false / 0 / "" / null / 空数组 / 空对象为假。 */
export function pyBool(value: unknown): boolean {
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	if (typeof value === "object" && value !== null) {
		return Object.keys(value).length > 0;
	}
	return Boolean(value);
}

/** Python 的 int()：数字向零截断，整数字符串可解析，布尔转 0/1，其余抛 PyValueError。 */
export function pyInt(value: unknown): number {
	if (typeof value === "boolean") {
		return value ? 1 : 0;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return Math.trunc(value);
	}
	if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) {
		return Number.parseInt(value, 10);
	}
	throw new PyValueError(`invalid literal for int(): ${JSON.stringify(value)}`);
}

/** 与 Python list(dict.fromkeys(xs)) 一致：保序去重。 */
export function uniq<T>(items: Iterable<T>): Array<T> {
	return [...new Set(items)];
}

/** 比较两个字符串（与 SQLite BINARY 排序一致，id 均为 ASCII）。 */
export function compareText(a: string, b: string): number {
	if (a < b) {
		return -1;
	}
	return a > b ? 1 : 0;
}
