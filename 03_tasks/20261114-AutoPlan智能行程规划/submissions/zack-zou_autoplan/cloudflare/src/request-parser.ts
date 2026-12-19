/**
 * 一句话出行需求 → 结构化请求（规则解析），按 Python 版 code/request_parser.py 逐条移植。
 *
 * 日期、人数、特殊需求等由规则确定性地换算，模型只在此基础上补充或修正（通过 plan_itinerary 的 overrides），
 * 避免大模型推算「下周三是几号」出错。
 */
import type { Poi, Repo } from "./repo.ts";
import {
	PyValueError,
	WEEKDAY_CN,
	addDays,
	dateValue,
	isoDate,
	parseIsoDate,
	prop,
	pyBool,
	pyInt,
	uniq,
	weekday,
} from "./util.ts";

const WD = new Map<string, number>([
	...Array.from(WEEKDAY_CN, (c, i): [string, number] => [c, i]),
	["天", 6],
]);
const CN_NUM = new Map<string, number>([
	["零", 0],
	["一", 1],
	["二", 2],
	["两", 2],
	["俩", 2],
	["三", 3],
	["仨", 3],
	["四", 4],
	["五", 5],
	["六", 6],
	["七", 7],
	["八", 8],
	["九", 9],
	["十", 10],
]);

export const NEED_KEYS = ["mobility", "wheelchair", "aed", "accessible_toilet", "parking"] as const;
export type NeedKey = (typeof NEED_KEYS)[number];
export const NEED_LABELS: Record<NeedKey, string> = {
	mobility: "腿脚不便（控制步行强度）",
	wheelchair: "轮椅通行",
	aed: "AED 急救设备",
	accessible_toilet: "无障碍厕所",
	parking: "停车位",
};
export const PACE_LABELS = { relaxed: "轻松", normal: "适中", packed: "紧凑" } as const;
export const TRANSPORT_LABELS = { public: "公共交通", taxi: "打车", drive: "自驾" } as const;
export type Pace = keyof typeof PACE_LABELS;
export type Transport = keyof typeof TRANSPORT_LABELS;
const isPace = (v: unknown): v is Pace => v === "relaxed" || v === "normal" || v === "packed";
const isTransport = (v: unknown): v is Transport => v === "public" || v === "taxi" || v === "drive";

// 兴趣关键词 → 景点标签
const INTEREST_KEYWORDS: Array<[string, Array<string>]> = [
	["历史", ["历史", "古迹", "古建", "文化", "皇家", "人文", "寺"]],
	["自然", ["自然", "风景", "山水", "湖", "公园", "园林", "植物", "湿地", "散步"]],
	["博物馆", ["博物馆", "展览", "展馆", "文物"]],
	["亲子", ["亲子", "孩子", "小孩", "儿童", "宝宝", "娃"]],
	["美食", ["美食", "小吃", "吃", "餐"]],
	["观景", ["观景", "俯瞰", "高处", "登高", "看城市"]],
	["夜景", ["夜景", "晚上"]],
	["购物", ["购物", "逛街", "买"]],
	["艺术", ["艺术", "画廊", "设计", "当代"]],
	["街区", ["街区", "胡同", "老街", "街巷"]],
];

const MOBILITY =
	/腿脚不好|腿脚不便|腿不好|膝盖|行动不便|走不了远|走不动|不能多走|少走路|体力差|拄拐|年纪大|走得慢|走不快|平缓/;
const WHEELCHAIR = /轮椅/;
const AED = /AED|aed|心脏|心脑血管|除颤|急救|心梗|冠心病/;
const TOILET = /无障碍(厕所|卫生间|洗手间)|无障碍如厕|厕所.{0,4}无障碍/;
const DRIVE = /自驾|开车|驾车|停车/;
const TAXI = /打车|出租车|网约车/;
const PUBLIC = /地铁|公交|公共交通/;
const LOCAL_FOOD = /当地特色|本地特色|特色菜|地道|本地菜|当地美食|当地菜/;
const NAP = /午睡|午休|睡午觉/;
const RAIN = /(?<!不)(可能|会|要|有)?下雨|有雨|雨天/;
const HOTEL = /住宿|酒店|住哪|入住/;
const SEARCH = /帮我找|找\s*\d+\s*个|找几个|有哪些地方|哪些地方|列出/;
const CLOCK = String.raw`(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*(?:[点:：时]\s*(\d{1,2}|半)?)`;
const RELAXED = /轻松|悠闲|慢慢|不赶|不用太赶|别太赶|不要太赶|休闲|佛系/;
const PACKED = /紧凑|特种兵|多去几个|尽量多|赶场/;
const N = String.raw`(\d+|[一二两俩三仨四五六七八九十])`;

export type Party = { adults: number; seniors: number; children: number };
export type Needs = Record<NeedKey, boolean>;

/** 字段顺序与 Python dataclass 一致（asdict 的输出顺序）。 */
export type TripRequest = {
	text: string;
	today: string;
	city: string | null; // 城市 id
	city_name: string | null;
	origin: string | null; // 出发城市 id（异地出行）
	origin_name: string | null;
	date: string | null;
	days: number;
	start_time: string;
	end_time: string;
	party: Party;
	needs: Needs;
	transport: Transport;
	pace: Pace;
	interests: Array<string>;
	must_visit: Array<string>; // poi id
	avoid: Array<string>; // poi id
	notes: Array<string>;
	missing: Array<string>;
	// 细粒度约束（来自用户原话，规划器逐项落实）
	intent: "plan" | "search"; // plan：排行程 / search：按条件找地点
	also_search: boolean; // 排行程的同时也要求找地点
	lunch_at: string | null; // 固定午饭时间，如 12:00
	local_food: boolean; // 午餐想吃当地特色
	infant_nap: boolean; // 婴儿午睡
	rain_expected: boolean; // 用户预计会下雨
	want_hotel: boolean; // 需要安排住宿
	hotel_by: string | null; // 必须在此时间前回酒店
	depart_at: string | null; // 离开城市的火车/飞机出发时间
	depart_kind: "rail" | "air" | null;
	preferred_times: Record<string, string>; // poi id → 用户希望的到达时间
	claims: Array<{ poi: string; close: string }>; // 用户声称的闭馆时间
	search_limit: number;
};

export type TripRequestDict = TripRequest & {
	group_size: number;
	weekday?: string;
	needs_active: Array<string>;
	pace_label: string;
	transport_label: string;
};

export function newRequest(text: string, today: string): TripRequest {
	return {
		text,
		today,
		city: null,
		city_name: null,
		origin: null,
		origin_name: null,
		date: null,
		days: 1,
		start_time: "09:00",
		end_time: "19:00",
		party: { adults: 1, seniors: 0, children: 0 },
		needs: {
			mobility: false,
			wheelchair: false,
			aed: false,
			accessible_toilet: false,
			parking: false,
		},
		transport: "public",
		pace: "normal",
		interests: [],
		must_visit: [],
		avoid: [],
		notes: [],
		missing: [],
		intent: "plan",
		also_search: false,
		lunch_at: null,
		local_food: false,
		infant_nap: false,
		rain_expected: false,
		want_hotel: false,
		hotel_by: null,
		depart_at: null,
		depart_kind: null,
		preferred_times: {},
		claims: [],
		search_limit: 3,
	};
}

/** dataclasses.replace + 各可变字段的浅拷贝。 */
export function copyRequest(req: TripRequest): TripRequest {
	return {
		...req,
		party: { ...req.party },
		needs: { ...req.needs },
		interests: [...req.interests],
		must_visit: [...req.must_visit],
		avoid: [...req.avoid],
		notes: [...req.notes],
		missing: [...req.missing],
	};
}

export function groupSize(req: TripRequest): number {
	return req.party.adults + req.party.seniors + req.party.children;
}

export function requestToDict(req: TripRequest): TripRequestDict {
	const date = req.date === null ? undefined : parseIsoDate(req.date);
	const out: TripRequestDict = {
		...structuredClone(req),
		group_size: groupSize(req),
		needs_active: NEED_KEYS.filter((k) => req.needs[k]).map((k) => NEED_LABELS[k]),
		pace_label: PACE_LABELS[req.pace],
		transport_label: TRANSPORT_LABELS[req.transport],
	};
	if (date !== undefined) {
		// 与 Python 的 dict 插入顺序一致：weekday 在 group_size 之后
		const { needs_active: active, pace_label: pace, transport_label: transport, ...head } = out;
		return {
			...head,
			weekday: `周${WEEKDAY_CN[weekday(date)] ?? ""}`,
			needs_active: active,
			pace_label: pace,
			transport_label: transport,
		};
	}
	return out;
}

function num(s: string): number | null {
	if (/^\d+$/.test(s)) {
		return Number(s);
	}
	const v = CN_NUM.get(s);
	if (v !== undefined) {
		return v;
	}
	if (s.length === 2 && s[0] === "十") {
		return 10 + (CN_NUM.get(s[1] ?? "") ?? 0);
	}
	return null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 「下午 3 点半」→ 15:30；assumePm 时，没有前缀的 1–7 点按下午处理（如「赶 6 点的火车」）。 */
export function clock(
	prefix: string | undefined,
	hour: string,
	minute: string | undefined,
	assumePm = false,
): string {
	let h = Number(hour);
	const m = minute === "半" ? 30 : Number(minute || 0);
	if (
		(prefix === "下午" ||
			prefix === "傍晚" ||
			prefix === "晚上" ||
			(assumePm && !prefix && h >= 1 && h <= 7)) &&
		h < 12
	) {
		h += 12;
	}
	return `${pad2(Math.min(h, 23))}:${pad2(Math.min(m, 59))}`;
}

function mustDate(y: number, m: number, d: number): number {
	const t = dateValue(y, m, d);
	if (t === undefined) {
		throw new PyValueError("day is out of range for month");
	}
	return t;
}

export function parseDate(text: string, today: number): number | null {
	if (text.includes("大后天")) {
		return addDays(today, 3);
	}
	if (text.includes("后天")) {
		return addDays(today, 2);
	}
	if (text.includes("明天") || text.includes("明日")) {
		return addDays(today, 1);
	}
	if (text.includes("今天") || text.includes("今日")) {
		return today;
	}
	const t = new Date(today);
	const year = t.getUTCFullYear();
	const month = t.getUTCMonth() + 1;
	const day = t.getUTCDate();
	let m = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/.exec(text);
	if (m) {
		return mustDate(Number(m[1]), Number(m[2]), Number(m[3]));
	}
	m = /(\d{1,2})月(\d{1,2})[日号]?/.exec(text);
	if (m) {
		const d = mustDate(year, Number(m[1]), Number(m[2]));
		return d >= today ? d : mustDate(year + 1, Number(m[1]), Number(m[2]));
	}
	m = /下个?月\s*(\d{1,2})[日号]/.exec(text);
	if (m) {
		const [y, mo] = month === 12 ? [year + 1, 1] : [year, month + 1];
		return mustDate(y, mo, Number(m[1]));
	}
	m = /(下下|下|这|本)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(text);
	if (m) {
		const target = WD.get(m[2] ?? "") ?? 0;
		const monday = addDays(today, -weekday(today));
		const week = m[1] === "下下" ? 2 : m[1] === "下" ? 1 : 0;
		let d = addDays(monday, 7 * week + target);
		if (d < today) {
			d = addDays(d, 7);
		}
		return d;
	}
	if (/(这|本)?周末/.test(text)) {
		const sat = addDays(today, (((5 - weekday(today)) % 7) + 7) % 7);
		return weekday(today) !== 6 ? sat : today;
	}
	m = /(\d{1,2})[日号]/.exec(text);
	if (m) {
		const dd = Number(m[1]);
		if (dd >= day) {
			return mustDate(year, month, dd);
		}
		const [y, mo] = month === 12 ? [year + 1, 1] : [year, month + 1];
		return mustDate(y, mo, dd);
	}
	return null;
}

export function parseParty(text: string): [Party, Array<string>] {
	const notes: Array<string> = [];
	let adults = 0;
	let seniors = 0;
	let children = 0;
	let m = new RegExp(`${N}\\s*(?:个|位|名)?\\s*(?:大人|成人|成年人)`).exec(text);
	if (m) {
		adults = num(m[1] ?? "") ?? 0;
	}
	m = new RegExp(`${N}\\s*(?:个|位|名)?\\s*(?:老人|长辈|老年人)`).exec(text);
	if (m) {
		seniors = num(m[1] ?? "") ?? 0;
	}
	m = new RegExp(`${N}\\s*(?:个|位|名)?\\s*(?:小孩|孩子|儿童|小朋友|娃|婴儿|宝宝)`).exec(text);
	if (m) {
		children = num(m[1] ?? "") ?? 0;
	}
	if (/爸妈|父母|爸爸妈妈|二老|公婆|岳父母/.test(text)) {
		seniors = Math.max(seniors, 2);
	} else if (/爷爷奶奶|外公外婆|姥姥姥爷/.test(text)) {
		seniors = Math.max(seniors, 2);
	} else if (
		/(带|陪)(着)?(我)?(爸|妈|老爸|老妈|母亲|父亲|奶奶|爷爷|外婆|外公|姥姥|老人)/.test(text) &&
		!seniors
	) {
		seniors = 1;
	}
	if (!children && /(带|和)(着)?(孩子|小孩|娃|儿子|女儿)|婴儿|宝宝/.test(text)) {
		children = 1;
	}
	if (!seniors && /老人|长辈|老年/.test(text)) {
		seniors = 1;
	}
	let total: number | null = null;
	m = new RegExp(`${N}\\s*(?:个人|人|位|口人)(?!民)`).exec(text);
	if (m) {
		total = num(m[1] ?? "");
	}
	if (/一个人|独自|自己一个|单人/.test(text)) {
		total = 1;
	}
	if (/情侣|两口子|夫妻|和老婆|和老公|和女朋友|和男朋友/.test(text)) {
		adults = Math.max(adults, 2);
	}
	const known = adults + seniors + children;
	if (total && total > known) {
		adults += total - known;
	}
	if (adults === 0 && (seniors || children)) {
		// 带老人/孩子出行，默认还有本人
		adults = /(老人|长辈).{0,3}(自己|独自)/.test(text) ? 0 : 1;
	}
	if (adults + seniors + children === 0) {
		adults = 1;
		notes.push("未提及人数，默认 1 位成人");
	}
	return [{ adults, seniors, children }, notes];
}

export function mentions(text: string, poi: Poi): string | undefined {
	return [poi.name, ...poi.aliases].find((n) => n.length >= 2 && text.includes(n));
}

export function parseRequest(input: string, today: number, repo: Repo): TripRequest {
	const text = input.trim();
	const req = newRequest(text, isoDate(today));
	const cities = repo.cities();

	// 城市：「从 A 去 B」「A 出发」「A 到 B」，否则取文中出现的可规划城市
	const hits = cities
		.filter((c) => text.includes(c.name))
		.map((c) => ({ pos: text.indexOf(c.name), c }))
		.toSorted((a, b) => a.pos - b.pos);
	// 出发地先在数据库城市中查找，再查扩充的全国城市（仅 Cloudflare 版开启）
	const findOrigin = (name: string): { id: string; name: string } | undefined =>
		cities.find((c) => c.name === name) ?? repo.originCity(name);
	let origin: { id: string; name: string } | undefined;
	let m = /从\s*(\S{2,3}?)\s*(?:出发)?\s*(?:去|到|飞|坐高铁去|前往)/.exec(text);
	if (m) {
		origin = findOrigin(m[1] ?? "");
	} else {
		m = /(\S{2,3}?)\s*出发/.exec(text);
		if (m) {
			origin = findOrigin(m[1] ?? "");
		}
	}
	const plannable = hits
		.map((h) => h.c)
		.filter((c) => !c.origin_only && (origin === undefined || c.id !== origin.id));
	let dest = plannable[0];
	if (dest === undefined) {
		// 没写城市但提到了景点名（如「故宫」）→ 反推城市
		for (const c of cities) {
			if (!c.origin_only && repo.pois(c.id).some((p) => mentions(text, p) !== undefined)) {
				dest = c;
				req.notes.push(`根据景点名推断目的地为${c.name}`);
				break;
			}
		}
	}
	const firstHit = hits[0];
	if (dest === undefined && firstHit && !origin) {
		req.notes.push(`${firstHit.c.name} 目前只作为出发地，暂无景点数据`);
	}
	if (dest) {
		req.city = dest.id;
		req.city_name = dest.name;
	} else {
		req.missing.push(
			`目的地城市（目前支持：${cities
				.filter((c) => !c.origin_only)
				.map((c) => c.name)
				.join("、")}）`,
		);
	}
	if (origin && dest && origin.id !== dest.id) {
		req.origin = origin.id;
		req.origin_name = origin.name;
	}

	// 日期与天数
	let date = parseDate(text, today);
	if (date === null) {
		date = addDays(today, 1);
		req.notes.push(`未提及日期，默认明天 ${isoDate(date)}`);
	}
	if (date < today) {
		req.notes.push("日期早于今天，已顺延到下一次");
		date = today;
	}
	req.date = isoDate(date);
	m = new RegExp(`(?<![\\d月号])${N}\\s*(?:天|日游)`).exec(text.replaceAll("一日游", "1天"));
	if (m) {
		const n = num(m[1] ?? "") ?? 1;
		req.days = Math.max(1, Math.min(3, n || 1));
		if ((n || 1) > 3) {
			req.notes.push("最多规划 3 天，已按 3 天处理");
		}
	}
	if (/一日游|当天往返|一天/.test(text)) {
		req.days = 1;
	}

	// 人员与特殊需求
	const [party, partyNotes] = parseParty(text);
	req.party = party;
	req.notes.push(...partyNotes);
	const needs = req.needs;
	needs.wheelchair = WHEELCHAIR.test(text);
	needs.mobility = MOBILITY.test(text) || needs.wheelchair;
	needs.aed = AED.test(text);
	needs.accessible_toilet = TOILET.test(text) || needs.wheelchair;
	needs.parking = DRIVE.test(text);

	if (needs.parking) {
		req.transport = "drive";
	} else if (TAXI.test(text)) {
		req.transport = "taxi";
	} else if (PUBLIC.test(text)) {
		req.transport = "public";
	} else if (needs.mobility) {
		req.transport = "taxi";
		req.notes.push("同行者行动不便，市内默认打车");
	}

	if (RELAXED.test(text) || needs.mobility || req.party.seniors) {
		req.pace = "relaxed";
	}
	if (PACKED.test(text) && !needs.mobility) {
		req.pace = "packed";
	}

	// 时间段
	m = /(早上|上午)?\s*(\d{1,2})\s*[点:：]\s*(\d{1,2}|半)?\s*(?:出发|开始)/.exec(text);
	if (m) {
		const mi = m[3] === "半" ? 30 : Number(m[3] || 0);
		req.start_time = `${pad2(Number(m[2]))}:${pad2(mi)}`;
	} else if (req.pace === "relaxed") {
		req.start_time = "09:30";
	} else if (req.pace === "packed") {
		req.start_time = "08:30";
	}
	m = /(晚上|下午)?\s*(\d{1,2})\s*[点:：]\s*(\d{1,2}|半)?\s*(?:前)?(?:回|结束|收工)/.exec(text);
	if (m) {
		const h = Number(m[2]) + ((m[1] === "晚上" || m[1] === "下午") && Number(m[2]) < 12 ? 12 : 0);
		const mi = m[3] === "半" ? 30 : Number(m[3] || 0);
		req.end_time = `${pad2(h)}:${pad2(mi)}`;
	} else if (req.pace === "relaxed") {
		req.end_time = "18:00";
	} else if (req.pace === "packed") {
		req.end_time = "20:30";
	}

	// 兴趣与指定景点
	for (const [tag, words] of INTEREST_KEYWORDS) {
		if (words.some((w) => text.includes(w))) {
			req.interests.push(tag);
		}
	}
	if (req.party.children && !req.interests.includes("亲子")) {
		req.interests.push("亲子");
	}
	if (req.city) {
		for (const poi of repo.pois(req.city)) {
			const hit = mentions(text, poi);
			if (!hit) {
				continue;
			}
			const at = text.indexOf(hit);
			const before = text.slice(Math.max(0, at - 4), at);
			if (/不去|不想去|别去|避开|不要/.test(before)) {
				req.avoid.push(poi.id);
			} else if (!req.must_visit.includes(poi.id)) {
				req.must_visit.push(poi.id);
			}
		}
	}
	parseConstraints(req, text, repo);
	return req;
}

/** 解析细粒度约束：找地点意图、固定午饭、当地特色、午睡、下雨、住宿、回酒店/赶车时间、指定时间与用户声称的闭馆时间。 */
function parseConstraints(req: TripRequest, text: string, repo: Repo): void {
	const planWords = /排(一|个)?(天|行程)|行程|玩/.test(text);
	const searchLimit = () => {
		const lim = /找\s*(\d+|[一二两三四五六七八九十])\s*个/.exec(text);
		if (lim) {
			req.search_limit = Math.max(1, Math.min(10, num(lim[1] ?? "") || 3));
		}
	};
	if (SEARCH.test(text) && planWords) {
		req.also_search = true;
		searchLimit();
	}
	if (SEARCH.test(text) && !planWords) {
		req.intent = "search";
		req.missing = req.missing.filter((x) => !x.startsWith("目的地")); // 找地点可以跨城市
		searchLimit();
	}
	let m =
		/(?:中午|午饭|午餐)[^，。,；;]{0,6}?(\d{1,2})\s*(?:点)?\s*[-–—~到至]\s*(\d{1,2})\s*点/.exec(
			text,
		);
	if (m) {
		req.lunch_at = clock("中午", m[1] ?? "0", undefined);
	} else {
		m = new RegExp(`${CLOCK}\\s*(?:吃午饭|吃饭|午饭|午餐)`).exec(text);
		if (m) {
			req.lunch_at = clock(m[1] || "中午", m[2] ?? "0", m[3]);
		}
	}
	req.local_food = LOCAL_FOOD.test(text);
	req.infant_nap = NAP.test(text) && req.party.children > 0;
	req.rain_expected = RAIN.test(text) && !/不(会|下)雨/.test(text);
	req.want_hotel = HOTEL.test(text);
	m = new RegExp(`${CLOCK}\\s*前[^，。,；;]{0,3}回(?:到)?酒店`).exec(text);
	if (m) {
		req.hotel_by = clock(m[1], m[2] ?? "0", m[3], true);
		req.want_hotel = true;
	}
	m = new RegExp(`${CLOCK}\\s*(?:的|出发的)?\\s*(火车|高铁|动车|飞机|航班)`).exec(text);
	if (m) {
		req.depart_at = clock(m[1], m[2] ?? "0", m[3], true);
		req.depart_kind = m[4] === "飞机" || m[4] === "航班" ? "air" : "rail";
		if (req.hotel_by && req.depart_at <= req.hotel_by) {
			req.depart_at = clock("下午", m[2] ?? "0", m[3]);
		}
	}
	if (req.lunch_at && req.lunch_at < req.start_time) {
		req.lunch_at = null;
	}
	if (req.city) {
		for (const poi of repo.pois(req.city)) {
			const name = mentions(text, poi);
			if (!name) {
				continue;
			}
			const tail = text.slice(text.indexOf(name) + name.length).slice(0, 24);
			let c = new RegExp(
				`^[^，。,；;]{0,8}?${CLOCK}\\s*(?:才|就)?\\s*(?:关门|闭馆|关园|结束营业|关)`,
			).exec(tail);
			if (c) {
				req.claims.push({ poi: poi.id, close: clock(c[1], c[2] ?? "0", c[3], true) });
			}
			c = new RegExp(`排\\s*(?:在)?\\s*${CLOCK}\\s*(?:去|到|进|入场|过去)`).exec(tail);
			if (c) {
				req.preferred_times[poi.id] = clock(c[1], c[2] ?? "0", c[3], true);
			}
		}
	}
}

const HHMM = /^\d{2}:\d{2}$/;

/** 把模型或前端的修正合并进请求，返回无法识别的字段说明。 */
export function applyOverrides(
	req: TripRequest,
	overrides: Record<string, unknown>,
	repo: Repo,
): Array<string> {
	const errors: Array<string> = [];
	for (const [key, value] of Object.entries(overrides)) {
		if (value === null || value === undefined) {
			continue;
		}
		switch (key) {
			case "city": {
				const city = repo.city(pyStr(value));
				if (city && !city.origin_only) {
					req.city = city.id;
					req.city_name = city.name;
					req.missing = req.missing.filter((x) => !x.startsWith("目的地"));
				} else {
					errors.push(`不支持的城市：${pyStr(value)}`);
				}
				break;
			}
			case "origin": {
				const key = pyStr(value);
				const city = pyBool(value) ? (repo.city(key) ?? repo.originCity(key)) : undefined;
				req.origin = city ? city.id : null;
				req.origin_name = city ? city.name : null;
				break;
			}
			case "date": {
				const d = parseIsoDate(pyStr(value));
				if (d === undefined) {
					errors.push(`日期格式应为 YYYY-MM-DD：${pyStr(value)}`);
				} else {
					req.date = isoDate(d);
				}
				break;
			}
			case "days": {
				req.days = Math.max(1, Math.min(3, pyInt(value)));
				break;
			}
			case "start_time":
			case "end_time": {
				if (HHMM.test(pyStr(value))) {
					req[key] = pyStr(value);
				} else {
					errors.push(`${key} 格式应为 HH:MM`);
				}
				break;
			}
			case "party": {
				if (isDict(value)) {
					for (const k of ["adults", "seniors", "children"] as const) {
						if (k in value) {
							req.party[k] = Math.max(0, Math.min(20, pyInt(prop(value, k))));
						}
					}
					if (groupSize(req) === 0) {
						req.party.adults = 1;
					}
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "needs": {
				if (isDict(value)) {
					for (const k of NEED_KEYS) {
						if (k in value) {
							req.needs[k] = pyBool(prop(value, k));
						}
					}
					if (req.needs.wheelchair) {
						req.needs.mobility = true;
					}
					if (req.needs.parking) {
						req.transport = "drive";
					}
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "transport": {
				if (isTransport(value)) {
					req.transport = value;
					if (value === "drive") {
						req.needs.parking = true;
					}
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "pace": {
				if (isPace(value)) {
					req.pace = value;
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "interests": {
				if (Array.isArray(value)) {
					req.interests = value.map(pyStr).slice(0, 8);
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "must_visit":
			case "avoid": {
				if (Array.isArray(value)) {
					const ids: Array<string> = [];
					const pois = req.city ? repo.pois(req.city) : [];
					for (const v of value) {
						const poi = pois.find(
							(p) => v === p.id || v === p.name || p.aliases.includes(pyStr(v)),
						);
						if (poi) {
							ids.push(poi.id);
						} else {
							errors.push(`未找到景点：${pyStr(v)}`);
						}
					}
					req[key] = ids;
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "lunch_at":
			case "hotel_by":
			case "depart_at": {
				if (value === "" || HHMM.test(pyStr(value))) {
					req[key] = pyStr(value) || null;
				} else {
					errors.push(`${key} 格式应为 HH:MM`);
				}
				break;
			}
			case "depart_kind": {
				if (value === "rail" || value === "air") {
					req.depart_kind = value;
				} else {
					errors.push(`忽略未知字段：${key}`);
				}
				break;
			}
			case "local_food":
			case "infant_nap":
			case "rain_expected":
			case "want_hotel": {
				req[key] = pyBool(value);
				break;
			}
			default: {
				errors.push(`忽略未知字段：${key}`);
			}
		}
	}
	return errors;
}

/** Python 的 str()：True/False/None 的写法与 Python 一致。 */
export function pyStr(value: unknown): string {
	if (value === true) {
		return "True";
	}
	if (value === false) {
		return "False";
	}
	if (value === null || value === undefined) {
		return "None";
	}
	return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function isDict(value: unknown): value is object {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export { uniq };
