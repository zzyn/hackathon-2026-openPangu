/**
 * 一句话差旅需求解析：出发地、目的地、出发日期、天数/晚数、预算、事由。
 * 按 Python 版 code/trip_parser.py 逐条移植，正则与日期规则保持一致。
 *
 * 日期统一由规则计算（不交给大模型心算星期几），保证“下周三”“这周末”等表达稳定可复现。
 */
import { ALIASES, CITIES } from "./travel-data.ts";
import { addDays, daysBetween, dateValue, isoDate, weekday } from "./util.ts";

const CN_DIGITS = new Map<string, number>([
	["零", 0],
	["〇", 0],
	["一", 1],
	["二", 2],
	["两", 2],
	["三", 3],
	["四", 4],
	["五", 5],
	["六", 6],
	["七", 7],
	["八", 8],
	["九", 9],
]);
const WEEKDAYS = new Map<string, number>([
	["一", 0],
	["二", 1],
	["三", 2],
	["四", 3],
	["五", 4],
	["六", 5],
	["日", 6],
	["天", 6],
	["末", 5],
	["1", 0],
	["2", 1],
	["3", 2],
	["4", 3],
	["5", 4],
	["6", 5],
	["7", 6],
]);
const NUM = String.raw`(\d+|[零〇一二两三四五六七八九十]+)`;

/** 支持阿拉伯数字与 1~99 的中文数字。 */
export function cnToInt(text: string): number {
	if (/^\d+$/.test(text)) {
		return Number(text);
	}
	const ten = text.indexOf("十");
	if (ten >= 0) {
		const tens = text.slice(0, ten);
		const ones = text.slice(ten + 1);
		return (tens ? (CN_DIGITS.get(tens) ?? 1) : 1) * 10 + (ones ? (CN_DIGITS.get(ones) ?? 0) : 0);
	}
	let value = 0;
	for (const ch of text) {
		value = value * 10 + (CN_DIGITS.get(ch) ?? 0);
	}
	return value;
}

export interface TripRequest {
	raw_text: string;
	origin: string | null;
	destination: string | null;
	depart_date: string | null; // YYYY-MM-DD
	return_date: string | null;
	days: number | null;
	nights: number | null;
	budget: number | null;
	purpose: string | null;
	date_expression: string | null;
	is_weekend: boolean;
	is_urgent: boolean; // 出发日为今天/明天：时间紧
	notes: Array<string>;
	missing: Array<string>;
}

const escapeRe = (s: string) => s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

// ---------------------------------------------------------------- 城市

// 按名称长度降序匹配，避免长名称被短名称截断
const byLength = (names: Array<string>) => names.toSorted((a, b) => b.length - a.length);

function findCities(text: string): Array<[number, string]> {
	const found: Array<[number, string]> = [];
	const taken = Array.from({ length: text.length }, () => false);
	const names = [...byLength([...CITIES.keys()]), ...byLength([...ALIASES.keys()])];
	for (const name of names) {
		for (const m of text.matchAll(new RegExp(escapeRe(name), "g"))) {
			const start = m.index;
			const end = start + name.length;
			if (taken.slice(start, end).some(Boolean)) {
				continue;
			}
			// 单字别称（如“京”“沪”）只在紧挨“去/到/飞/从”时才算城市，避免误伤；
			// 与 Python 版一致，出现在句首时也算（Python 中 "" in "去到…" 为真）
			if (name.length === 1) {
				const prev = start > 0 ? (text[start - 1] ?? "") : "";
				if (prev && !"去到飞从赴往".includes(prev)) {
					continue;
				}
			}
			taken.fill(true, start, end);
			found.push([start, ALIASES.get(name) ?? name]);
		}
	}
	return found.toSorted((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
}

/** 默认先出现的城市为出发地；“去深圳，从北京出发”这类倒装按“从/去”标记纠正。 */
function parseCities(text: string, req: TripRequest): void {
	const hits = findCities(text).map(([, c]) => c);
	const go = "(?:去|到|飞往|飞|赴|前往)";
	const [first, second] = hits;
	if (first !== undefined && second !== undefined) {
		req.origin = first;
		req.destination = second;
		if (
			new RegExp(go + escapeRe(first)).test(text) &&
			new RegExp(`从${escapeRe(second)}`).test(text)
		) {
			req.origin = second;
			req.destination = first;
		}
	} else if (first !== undefined) {
		if (new RegExp(go + escapeRe(first)).test(text)) {
			req.destination = first;
		} else {
			req.origin = first;
		}
	}
}

// ---------------------------------------------------------------- 日期

/** 解析出发日期，返回 [日期, 原文表达]；日期写法存在但不是合法日历日时返回 [undefined, 表达]。 */
function resolveDate(text: string, today: number): [number | undefined, string | null] {
	const rel: Array<[string, number]> = [
		["大后天", 3],
		["今天", 0],
		["今日", 0],
		["明天", 1],
		["明日", 1],
		["后天", 2],
	];
	for (const [word, offset] of rel) {
		if (text.includes(word)) {
			return [addDays(today, offset), word];
		}
	}

	const monday = addDays(today, -weekday(today));
	const year = new Date(today).getUTCFullYear();
	const month = new Date(today).getUTCMonth() + 1;
	const dayOfMonth = new Date(today).getUTCDate();

	let m = /(下下|下个?|这个?|本)?(?:周|星期|礼拜)([一二三四五六日天末1-7])/.exec(text);
	if (m) {
		const prefix = m[1] ?? "";
		const wdChar = m[2] ?? "";
		const wd = WEEKDAYS.get(wdChar) ?? 0;
		let target: number;
		if (prefix.startsWith("下下")) {
			target = addDays(monday, 14 + wd);
		} else if (prefix.startsWith("下")) {
			target = addDays(monday, 7 + wd);
		} else {
			// “周五”“这周五”：取本周的那天；已经过去则顺延到下周。周日说“这周末”指的是今天，不顺延
			target = addDays(monday, wd);
			if (target < today) {
				const weekendToday = wdChar === "末" && weekday(today) === 6;
				target = weekendToday ? today : addDays(target, 7);
			}
		}
		return [target, m[0]];
	}

	m = new RegExp(`下个?月${NUM}[号日]`).exec(text);
	if (m) {
		const [y, mo] = month === 12 ? [year + 1, 1] : [year, month + 1];
		return [dateValue(y, mo, cnToInt(m[1] ?? "")), m[0]];
	}

	m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?/.exec(text);
	if (m) {
		return [dateValue(Number(m[1]), Number(m[2]), Number(m[3])), m[0]];
	}

	m = new RegExp(`${NUM}月${NUM}[号日]`).exec(text);
	if (m) {
		const mo = cnToInt(m[1] ?? "");
		const d = cnToInt(m[2] ?? "");
		const y = mo > month || (mo === month && d >= dayOfMonth) ? year : year + 1;
		return [dateValue(y, mo, d), m[0]];
	}

	m = new RegExp(`(?<![月\\d])${NUM}[号日](?!程)`).exec(text);
	if (m) {
		const d = cnToInt(m[1] ?? "");
		let [y, mo] = [year, month];
		if (d < dayOfMonth) {
			[y, mo] = mo === 12 ? [y + 1, 1] : [y, mo + 1];
		}
		return [dateValue(y, mo, d), m[0]];
	}
	return [undefined, null];
}

// ---------------------------------------------------------------- 天数 / 预算 / 事由

function parseDuration(text: string, req: TripRequest): void {
	const mDays = new RegExp(`${NUM}天`).exec(text);
	const mNights = new RegExp(`(?:住)?${NUM}(?:晚|夜)`).exec(text);
	if (mDays) {
		req.days = cnToInt(mDays[1] ?? "");
	}
	if (mNights) {
		req.nights = cnToInt(mNights[1] ?? "");
	}
	if (req.days !== null && req.nights === null) {
		req.nights = Math.max(req.days - 1, 0); // 两天 = 1 晚，三天 = 2 晚
	} else if (req.nights !== null && req.days === null) {
		req.days = req.nights + 1; // 住一晚 = 2 天行程
	}
}

function parseBudget(text: string): number | null {
	const m =
		/预算[^\d零一二两三四五六七八九十]{0,4}(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?/.exec(text) ??
		/(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?\s*(?:元|块)(?:以内|以下|左右)?/.exec(text);
	if (!m) {
		return null;
	}
	const value = Number(m[1]);
	const unit = (m[2] ?? "").toLowerCase();
	return (
		value * (unit === "万" || unit === "w" ? 10_000 : unit === "千" || unit === "k" ? 1000 : 1)
	);
}

const WORD = String.raw`[^，,。；;！!？?\s]`;
const PURPOSE_PATTERN = new RegExp(
	`(见客户|拜访${WORD}{0,6}|开会|参加${WORD}{0,4}|探望${WORD}{0,6}|培训|面试|谈判|考察${WORD}{0,4}|出差|调研)`,
);

export function parseTripRequest(text: string, today: number): TripRequest {
	const textNorm = text.replaceAll(/\s+/g, "");
	const req: TripRequest = {
		raw_text: text,
		origin: null,
		destination: null,
		depart_date: null,
		return_date: null,
		days: null,
		nights: null,
		budget: null,
		purpose: null,
		date_expression: null,
		is_weekend: false,
		is_urgent: false,
		notes: [],
		missing: [],
	};

	parseCities(textNorm, req);
	const [date, expr] = resolveDate(textNorm, today);
	parseDuration(textNorm, req);
	req.budget = parseBudget(textNorm);
	req.purpose = PURPOSE_PATTERN.exec(textNorm)?.[1] ?? null;

	if (expr !== null && date === undefined) {
		req.notes.push(`日期「${expr}」不是有效日期，请确认`);
	}
	if (date !== undefined) {
		req.depart_date = isoDate(date);
		req.date_expression = expr;
		if (req.nights !== null) {
			req.return_date = isoDate(addDays(date, req.nights));
		}
		req.is_weekend = weekday(date) >= 5 || (expr ?? "").includes("周末");
		req.is_urgent = daysBetween(today, date) <= 1;
		if (date < today) {
			req.notes.push(`出发日期 ${isoDate(date)} 早于今天 ${isoDate(today)}，请确认`);
		}
		if (req.is_urgent) {
			req.notes.push(
				`出发日为${date === today ? "今天" : "明天"}，时间紧，已直接查询 ${isoDate(date)} 当日航班，余票与价格波动大，建议尽快出票`,
			);
		}
		if (req.is_weekend) {
			req.notes.push("周末出行，航班/酒店通常有溢价，需关注是否超标");
		}
	}

	const required: Array<[keyof TripRequest, string]> = [
		["origin", "出发城市"],
		["destination", "目的城市"],
		["depart_date", "出发日期"],
		["days", "出行天数"],
		["budget", "预算"],
	];
	for (const [key, label] of required) {
		if (req[key] === null) {
			req.missing.push(label);
		}
	}
	return req;
}
