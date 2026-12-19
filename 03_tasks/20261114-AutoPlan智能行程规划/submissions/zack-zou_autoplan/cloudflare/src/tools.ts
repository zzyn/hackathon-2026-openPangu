/**
 * Agent 可调用的工具（全部查询数据库）、工具 JSON Schema、数字溯源核验与行程回查。
 * 按 Python 版 code/tools.py 逐个移植。
 *
 * 数据安全：
 * - 行程里的所有数字由 planner.ts 基于数据库计算，模型只能通过 plan_itinerary 的参数影响规划；
 * - 模型最终讲解中的数字会被 auditNumbers 与本次会话中工具返回的全部数据逐一比对，找不到出处的数字会被标出。
 */
import { buildPlan, toMin } from "./planner.ts";
import type { Plan } from "./planner.ts";
import type { City, Repo } from "./repo.ts";
import {
	NEED_KEYS,
	applyOverrides,
	copyRequest,
	parseRequest,
	pyStr,
	requestToDict,
} from "./request-parser.ts";
import type { TripRequest, TripRequestDict } from "./request-parser.ts";
import {
	PyValueError,
	WEEKDAY_CN,
	errorMessage,
	fmtG,
	isoDate,
	parseIsoDate,
	prop,
	pyBool,
	pyInt,
	uniq,
	weekday,
} from "./util.ts";

type SchemaProp = {
	type: string;
	description?: string;
	enum?: Array<string>;
	items?: { type: string };
	properties?: Record<string, SchemaProp>;
};

const REQ_PROPS: Record<string, SchemaProp> = {
	city: { type: "string", description: "目的地城市：北京 / 杭州 / 东京" },
	origin: { type: "string", description: "出发城市（异地出行时），如 上海；本地游传空字符串" },
	date: { type: "string", description: "第一天日期 YYYY-MM-DD" },
	days: { type: "integer", description: "天数 1–3" },
	start_time: { type: "string", description: "每天出发时间 HH:MM" },
	end_time: { type: "string", description: "每天结束时间 HH:MM" },
	party: {
		type: "object",
		description: "人员构成",
		properties: {
			adults: { type: "integer" },
			seniors: { type: "integer" },
			children: { type: "integer" },
		},
	},
	needs: {
		type: "object",
		description: "特殊需求开关",
		properties: {
			mobility: { type: "boolean", description: "腿脚不便，控制步行强度" },
			wheelchair: { type: "boolean" },
			aed: { type: "boolean" },
			accessible_toilet: { type: "boolean" },
			parking: { type: "boolean", description: "自驾需停车位" },
		},
	},
	transport: { type: "string", enum: ["public", "taxi", "drive"] },
	pace: { type: "string", enum: ["relaxed", "normal", "packed"] },
	interests: {
		type: "array",
		items: { type: "string" },
		description: "兴趣标签：历史/自然/博物馆/亲子/美食/观景/夜景/购物/艺术/街区",
	},
	lunch_at: {
		type: "string",
		description: "固定午饭开始时间 HH:MM，如用户说「12–13 点吃午饭」传 12:00",
	},
	local_food: { type: "boolean", description: "午餐想吃当地特色" },
	infant_nap: { type: "boolean", description: "有婴儿需要午睡" },
	rain_expected: { type: "boolean", description: "用户预计会下雨（数据库天气不变，仅优先室内）" },
	want_hotel: { type: "boolean", description: "需要安排住宿" },
	hotel_by: { type: "string", description: "必须在此时间前回到酒店 HH:MM" },
	depart_at: { type: "string", description: "离开城市的火车/飞机出发时间 HH:MM" },
	depart_kind: { type: "string", enum: ["rail", "air"] },
};

/** OpenAI 兼容的工具定义（与 Workers AI 的 ChatCompletionFunctionTool 兼容）。 */
type ToolSchema = {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: {
			type: "object";
			properties: Record<string, SchemaProp>;
			required?: Array<string>;
		};
	};
};

export const TOOL_SCHEMAS: Array<ToolSchema> = [
	{
		type: "function",
		function: {
			name: "parse_request",
			description:
				"把用户原话解析为结构化需求：城市、日期（已换算 YYYY-MM-DD）、天数、人员构成、特殊需求（腿脚不便/轮椅/AED/无障碍厕所/停车）、交通方式、节奏、兴趣、指定景点。必须第一个调用。",
			parameters: {
				type: "object",
				properties: { text: { type: "string", description: "用户原话" } },
				required: ["text"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "get_weather",
			description:
				"查询数据库中某城市某天的天气（Open-Meteo 实时预报的缓存，覆盖今天起 16 天）：天气、气温、降水概率、风力及来源。",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string" },
					date: { type: "string", description: "YYYY-MM-DD" },
				},
				required: ["city", "date"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_pois",
			description:
				"查询数据库中某城市的景点：开放时间、当天是否闭馆、门票、排队时长、步行强度、无障碍/AED/停车标注及数据来源。",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string" },
					date: { type: "string", description: "YYYY-MM-DD，用于判断闭馆" },
					tag: { type: "string", description: "可选，按标签筛选，如 博物馆" },
				},
				required: ["city", "date"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_hotels",
			description: "查询数据库中某城市的酒店样例：价格、评分、无障碍客房、停车、AED。",
			parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
		},
	},
	{
		type: "function",
		function: {
			name: "get_intercity",
			description: "查询两城之间的城际交通样例（高铁/航班班次、时长、票价）。",
			parameters: {
				type: "object",
				properties: { origin: { type: "string" }, city: { type: "string" } },
				required: ["origin", "city"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "find_places",
			description:
				"按设施条件在数据库中查找地点（景点、餐厅、酒店），用于「帮我找几个有 AED、无障碍厕所、能停车的地方」这类问题，" +
				"不生成行程。注意：数据库只记录场所内是否配备 AED，没有 AED 的距离数据。",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string", description: "城市；不传则搜索全部城市" },
					aed: { type: "boolean" },
					accessible_toilet: { type: "boolean" },
					parking: { type: "boolean" },
					wheelchair: { type: "boolean" },
					prefer_easy: {
						type: "boolean",
						description: "同行有老人或行动不便者时传 true，优先步行强度低的地方",
					},
					limit: { type: "integer", description: "返回数量，默认 3" },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "plan_itinerary",
			description:
				"按需求生成行程（时间窗、排队、交通、天气、住宿、特殊人群约束都由规划器基于数据库计算）。" +
				"可通过 overrides 修正 parse_request 的理解偏差，通过 must_visit/avoid 指定或排除景点；可多次调用比较，最终以最后一次为准。",
			parameters: {
				type: "object",
				properties: {
					overrides: {
						type: "object",
						description: "需要修正的需求字段（只传要改的）",
						properties: REQ_PROPS,
					},
					must_visit: {
						type: "array",
						items: { type: "string" },
						description: "必去景点 ID 或名称",
					},
					avoid: { type: "array", items: { type: "string" }, description: "排除的景点 ID 或名称" },
				},
			},
		},
	},
];
export const TOOL_NAMES = new Set(TOOL_SCHEMAS.map((t) => t.function.name));

const INTENSITY_LABEL: Record<number, string> = { 1: "低", 2: "中", 3: "高" };
const MAX_PLAN_CALLS = 3; // 单次会话最多规划 3 次，防止模型在冲突约束下反复重试

/** 工具调用失败，message 作为工具结果返回给模型，让它自行修正。 */
export class ToolError extends Error {}

/** 工具签名：必填参数与可选参数（与 Python 函数签名一致）。 */
const SIGNATURES: Record<string, [Array<string>, Array<string>]> = {
	parse_request: [["text"], []],
	get_weather: [["city", "date"], []],
	search_pois: [["city", "date"], ["tag"]],
	search_hotels: [["city"], []],
	get_intercity: [["origin", "city"], []],
	find_places: [
		[],
		["city", "aed", "accessible_toilet", "parking", "wheelchair", "limit", "prefer_easy"],
	],
	plan_itinerary: [[], ["overrides", "must_visit", "avoid"]],
};

// 工具结果是任意 JSON（与 Python 返回的 dict 一致），前端与模型按字段读取
export type ToolResult = Record<string, unknown>;

/** 一次规划会话：保存解析结果、最后一次规划，以及返回给模型的全部数据（用于数字核验）。 */
export class Session {
	request: TripRequest | null = null;
	plan: Plan | null = null;
	searched = false;
	planCalls = 0;
	readonly calls: Array<string> = [];
	readonly evidence: Array<string> = []; // 工具返回的原始 JSON 文本

	constructor(
		readonly repo: Repo,
		readonly today: number,
		readonly uiOverrides: Record<string, unknown> = {},
	) {}

	run(name: string, args: unknown): ToolResult {
		this.calls.push(name);
		let result: ToolResult;
		try {
			result = this.dispatch(name, args);
		} catch (error) {
			if (error instanceof ToolError) {
				result = { error: error.message };
			} else if (
				error instanceof PyValueError ||
				error instanceof TypeError ||
				error instanceof RangeError
			) {
				result = { error: `参数不正确：${errorMessage(error)}` };
			} else {
				throw error;
			}
		}
		this.evidence.push(JSON.stringify(result));
		return result;
	}

	private dispatch(name: string, args: unknown): ToolResult {
		const signature = SIGNATURES[name];
		if (!signature) {
			return { error: `未知工具：${name}` };
		}
		checkArgs(name, args, ...signature);
		const a = (key: string) => prop(args, key);
		switch (name) {
			case "parse_request": {
				return this.parseRequest(a("text"));
			}
			case "get_weather": {
				return this.getWeather(a("city"), a("date"));
			}
			case "search_pois": {
				return this.searchPois(a("city"), a("date"), a("tag"));
			}
			case "search_hotels": {
				return this.searchHotels(a("city"));
			}
			case "get_intercity": {
				return this.getIntercity(a("origin"), a("city"));
			}
			case "find_places": {
				return this.findPlaces(args);
			}
			default: {
				return this.planItinerary(a("overrides"), a("must_visit"), a("avoid"));
			}
		}
	}

	private cityOf(city: unknown): City {
		const c = this.repo.city(pyStr(city).trim());
		if (!c) {
			throw new ToolError(
				`数据库中没有城市「${pyStr(city)}」，可选：${this.repo
					.cities()
					.map((x) => x.name)
					.join("、")}`,
			);
		}
		return c;
	}

	// ---------------------------------------------------------------- 工具
	private parseRequest(text: unknown): ToolResult {
		const req = parseRequest(pyStr(text), this.today, this.repo);
		const errors = applyOverrides(req, this.uiOverrides, this.repo);
		this.request = req;
		const d: TripRequestDict & {
			today: string;
			ui_confirmed_fields?: Array<string>;
			override_errors?: Array<string>;
		} = {
			...requestToDict(req),
			today: `${isoDate(this.today)}（周${WEEKDAY_CN[weekday(this.today)] ?? ""}）`,
		};
		if (Object.keys(this.uiOverrides).length) {
			d.ui_confirmed_fields = Object.keys(this.uiOverrides).toSorted();
		}
		if (errors.length) {
			d.override_errors = errors;
		}
		return d;
	}

	private getWeather(city: unknown, date: unknown): ToolResult {
		const c = this.cityOf(city);
		const day = isoOrThrow(date);
		const w = this.repo.weather(c.id, day);
		if (!w) {
			const [lo, hi] = this.repo.weatherRange();
			return {
				city: c.name,
				date: pyStr(date),
				available: false,
				note: `天气数据仅覆盖 ${lo}~${hi}`,
			};
		}
		return {
			city: c.name,
			date: w.date,
			condition: w.condition,
			temp_min: w.temp_min,
			temp_max: w.temp_max,
			precip_prob: w.precip_prob,
			wind_level: w.wind_level,
			source: w.source,
		};
	}

	private searchPois(city: unknown, date: unknown, tag: unknown): ToolResult {
		const c = this.cityOf(city);
		const d = parseIsoDate(isoOrThrow(date)) ?? 0;
		const wd = weekday(d);
		const dayType = wd >= 5 ? "weekend" : "weekday";
		const rows: Array<ToolResult> = [];
		for (const p of this.repo.pois(c.id)) {
			if (pyBool(tag) && !p.tags.includes(pyStr(tag))) {
				continue;
			}
			rows.push({
				id: p.id,
				name: p.name,
				tags: p.tags,
				indoor: p.indoor,
				rating: p.rating,
				hours: `${p.open_time}-${p.close_time}（最晚入场 ${p.last_entry}）`,
				closed_on_date: p.closed_weekdays.includes(wd),
				ticket_adult: p.ticket_adult,
				visit_min: p.visit_min,
				queue_min: p.queue[dayType] ?? {},
				intensity: p.intensity,
				intensity_label: INTENSITY_LABEL[p.intensity],
				walk_m: p.walk_m,
				wheelchair: p.wheelchair,
				accessible_toilet: p.accessible_toilet,
				aed: p.aed,
				parking: p.parking,
				sources: [p.hours_source, p.access_source],
			});
		}
		return {
			city: c.name,
			date: pyStr(date),
			currency: c.currency,
			count: rows.length,
			pois: rows,
		};
	}

	private searchHotels(city: unknown): ToolResult {
		const c = this.cityOf(city);
		return {
			city: c.name,
			currency: c.currency,
			hotels: this.repo.hotels(c.id).map((h) => ({
				id: h.id,
				name: h.name,
				area: h.area,
				tier: h.tier,
				rating: h.rating,
				price_per_night: h.price_per_night,
				accessible_room: h.accessible_room,
				parking: h.parking,
				aed: h.aed,
				source: h.source,
			})),
		};
	}

	private getIntercity(origin: unknown, city: unknown): ToolResult {
		// 出发地可以是扩充的全国城市（仅 Cloudflare 版）
		const a = this.repo.originCity(pyStr(origin).trim()) ?? this.cityOf(origin);
		const b = this.cityOf(city);
		const stored = this.repo.routes(a.id, b.id);
		const estimated = stored.length ? undefined : this.repo.estimatedRoute(a.id, b.id);
		if (estimated) {
			return {
				origin: a.name,
				city: b.name,
				estimated: true,
				note: "数据库未收录这两地之间的班次，以下为按距离估算的时长（每小时一班），不代表真实车次；票价未收录，请以 12306 / 航司为准",
				routes: [
					{
						mode: estimated.mode,
						from: estimated.from_hub.name,
						to: estimated.to_hub.name,
						distance_km: estimated.distance_km,
						duration_min: estimated.duration_min,
						source: estimated.source,
					},
				],
			};
		}
		return {
			origin: a.name,
			city: b.name,
			routes: stored.map((r) => ({
				mode: r.mode,
				from: r.from_hub.name,
				to: r.to_hub.name,
				duration_min: r.duration_min,
				price: r.price,
				currency: r.currency,
				go_departures: r.go_departures,
				back_departures: r.back_departures,
				source: r.source,
			})),
		};
	}

	private findPlaces(args: unknown): ToolResult {
		this.searched = true;
		const a = (key: string) => prop(args, key);
		let preferEasy = pyBool(a("prefer_easy"));
		if (this.request && (this.request.needs.mobility || this.request.party.seniors > 0)) {
			preferEasy = true; // 同行有老人/行动不便者：无论模型是否传参，都优先平缓的地方
		}
		const city = a("city");
		const cities = pyBool(city)
			? [this.cityOf(city)]
			: this.repo.cities().filter((c) => !c.origin_only);
		const want = (["aed", "accessible_toilet", "parking", "wheelchair"] as const).filter((k) =>
			pyBool(a(k)),
		);
		type Place = {
			kind: string;
			id: string;
			name: string;
			city: string;
			area: string;
			rating: number;
			intensity: number;
			walking: string;
			aed: boolean;
			accessible_toilet: boolean;
			parking: boolean;
			wheelchair: boolean;
			source: string;
			note: string;
		};
		const rows: Array<Place> = [];
		for (const c of cities) {
			for (const p of this.repo.pois(c.id)) {
				rows.push({
					kind: "景点",
					id: p.id,
					name: p.name,
					city: c.name,
					area: p.area,
					rating: p.rating,
					intensity: p.intensity,
					walking: `步行强度${INTENSITY_LABEL[p.intensity] ?? ""}（${p.intensity}/3）`,
					aed: p.aed,
					accessible_toilet: p.accessible_toilet,
					parking: p.parking,
					wheelchair: p.wheelchair,
					source: p.access_source,
					note: p.access_note,
				});
			}
			for (const r of this.repo.restaurants(c.id)) {
				rows.push({
					kind: "餐厅",
					id: r.id,
					name: r.name,
					city: c.name,
					area: r.cuisine,
					rating: 0,
					intensity: 1,
					walking: "餐厅（无园区步行）",
					aed: Boolean(r.aed),
					accessible_toilet: Boolean(r.accessible_toilet),
					parking: Boolean(r.parking),
					wheelchair: Boolean(r.wheelchair),
					source: r.source,
					note: "",
				});
			}
		}
		const matched = rows
			.filter((r) => want.every((k) => r[k]))
			.toSorted(
				(x, y) =>
					Number(x.kind !== "景点") - Number(y.kind !== "景点") ||
					(preferEasy ? x.intensity - y.intensity : 0) ||
					y.rating - x.rating,
			);
		const limitArg = a("limit");
		const limit = Math.max(1, Math.min(10, pyBool(limitArg) ? pyInt(limitArg) : 3));
		return {
			criteria: want,
			prefer_easy: preferEasy,
			searched_cities: cities.map((c) => c.name),
			total_matched: matched.length,
			places: matched.slice(0, limit),
			enough: matched.length >= limit,
			data_limits:
				"数据库只记录场所内是否配备 AED / 无障碍厕所 / 停车场，没有 AED 与场所的距离数据，" +
				"因此「AED 在 X 米内」无法核实，只能确认场所内是否配有 AED；设施标注为样例数据，未实地核验。",
		};
	}

	private planItinerary(overrides: unknown, mustVisit: unknown, avoid: unknown): ToolResult {
		if (this.request === null) {
			throw new ToolError("请先调用 parse_request");
		}
		this.planCalls += 1;
		if (this.planCalls > MAX_PLAN_CALLS) {
			throw new ToolError(
				`已规划 ${MAX_PLAN_CALLS} 次，不能再调整，请基于最后一次 plan_itinerary 的结果直接回答用户；约束互相冲突时，如实说明冲突并给出建议`,
			);
		}
		const req = copyRequest(this.request);
		const extra: Record<string, unknown> = isDict(overrides)
			? Object.fromEntries(Object.entries(overrides))
			: {};
		if (overrides !== null && overrides !== undefined && !isDict(overrides)) {
			throw new TypeError("overrides 应为对象");
		}
		if (mustVisit !== null && mustVisit !== undefined) {
			if (!Array.isArray(mustVisit)) {
				throw new TypeError("must_visit 应为数组");
			}
			const names: Array<unknown> = mustVisit;
			extra.must_visit = uniq([...req.must_visit, ...names]);
		}
		if (avoid !== null && avoid !== undefined) {
			extra.avoid = avoid;
		}
		const newCity = pyBool(extra.city) ? this.repo.city(pyStr(extra.city)) : undefined;
		if ("city" in extra && req.city && newCity && newCity.id !== req.city) {
			req.must_visit = [];
			req.avoid = [];
		}
		const errors = applyOverrides(req, extra, this.repo);
		applyOverrides(req, this.uiOverrides, this.repo); // 用户在页面上确认的字段优先
		const ignored = Object.keys(extra)
			.filter((k) => k in this.uiOverrides)
			.toSorted();
		if (req.missing.length || !req.city) {
			throw new ToolError(
				`需求缺少：${(req.missing.length ? req.missing : ["目的地城市"]).join("、")}`,
			);
		}
		const plan = buildPlan(this.repo, req);
		if (errors.length) {
			plan.warnings = [...plan.warnings, ...errors];
		}
		this.request = req;
		this.plan = plan;
		const result: ToolResult = compactPlan(plan);
		if (ignored.length) {
			// 明确告诉模型哪些修改没有生效，避免它反复用同样的参数重试
			result.ignored_overrides = ignored;
			result.ignored_reason =
				"这些字段已由用户在页面上确认，规划器强制采用用户的值，你的修改不会生效；请勿再修改，按用户确认的值回答";
		}
		result.plan_calls_left = MAX_PLAN_CALLS - this.planCalls;
		return result;
	}
}

function isDict(value: unknown): value is object {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isoOrThrow(value: unknown): string {
	const d = parseIsoDate(pyStr(value));
	if (d === undefined) {
		throw new PyValueError(`Invalid isoformat string: '${pyStr(value)}'`);
	}
	return isoDate(d);
}

/** 与 Python 函数签名的效果一致：缺少必填参数、出现未知参数时报「参数不正确」。 */
function checkArgs(
	name: string,
	args: unknown,
	required: Array<string>,
	optional: Array<string>,
): void {
	if (!isDict(args)) {
		throw new TypeError(`${name}() 参数应为 JSON 对象`);
	}
	const keys = Object.keys(args);
	const missing = required.filter((k) => !keys.includes(k));
	if (missing.length) {
		throw new TypeError(`${name}() 缺少参数：${missing.join("、")}`);
	}
	const unknown = keys.filter((k) => !required.includes(k) && !optional.includes(k));
	if (unknown.length) {
		throw new TypeError(`${name}() 不支持的参数：${unknown.join("、")}`);
	}
}

export const MODE_CN: Record<string, string> = {
	walk: "步行",
	taxi: "打车",
	metro: "地铁",
	drive: "自驾",
};

/** 给模型看的精简版行程（完整数据由前端直接渲染）。 */
export function compactPlan(plan: Plan): ToolResult {
	const days = plan.days.map((d) => {
		const lines: Array<string> = [];
		for (const x of d.items) {
			if (x.type === "stop") {
				const flags = x.need_flags.map((f) => (f.ok ? "✓" : "✗") + f.label).join("");
				lines.push(
					`${x.start}-${x.end} ${x.name}（排队${x.queue_min}分钟，门票${x.ticket.formula}，` +
						`步行强度${x.walking.intensity}${flags ? `，${flags}` : ""}）` +
						(x.warnings.length ? ` 注意：${x.warnings.join("；")}` : ""),
				);
			} else if (x.type === "travel") {
				lines.push(
					`${x.depart}-${x.arrive} ${MODE_CN[x.mode] ?? x.mode} ${x.from}→${x.to} ${x.minutes}分钟`,
				);
			} else if (x.type === "meal") {
				lines.push(`${x.start}-${x.end} ${x.label}：${x.name}`);
			} else if (x.type === "rest" || x.type === "wait") {
				lines.push(`${x.start}-${x.end} ${x.reason}`);
			} else if (x.type === "intercity") {
				lines.push(`${x.depart}-${x.arrive} ${x.mode} ${x.code} ${x.from}→${x.to}`);
			} else {
				lines.push(
					`${x.time} 从${x.hub}乘${x.kind === "air" ? "飞机" : "火车"}离开（用户提供的时间）`,
				);
			}
		}
		const w = d.weather;
		return {
			date: d.date,
			weekday: d.weekday,
			weather: w ? `${w.condition} ${w.temp_min}~${w.temp_max}℃` : "无天气数据",
			timeline: lines,
			walk_m: d.stats.walk_m,
		};
	});
	return {
		title: plan.title,
		days,
		hotel: plan.hotel ? `${plan.hotel.formula}（${plan.hotel.name}）` : null,
		cost_totals: plan.cost.totals,
		per_person: plan.cost.per_person,
		needs_coverage: plan.needs_coverage.map(
			(c) =>
				`${c.label} ${c.covered}/${c.total}` +
				(c.missing.length ? `，未满足：${c.missing.join("、")}` : ""),
		),
		warnings: plan.warnings,
		notes: plan.notes,
	};
}

// ---------------------------------------------------------------- 数字核验

const NUM = /\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|\d+(?:,\d{3})*(?:\.\d+)?/g;
// 序号、人数等小整数不做核验
const SMALL_INT_MAX = 10;

function norm(tok: string): string {
	if (tok.includes(":") || tok.includes("-")) {
		return tok.includes(":") ? tok.padStart(5, "0") : tok;
	}
	return fmtG(Number(tok.replaceAll(",", "")));
}

export function numberSet(texts: Array<string>): Set<string> {
	const out = new Set<string>();
	for (const t of texts) {
		for (const tok of t.match(NUM) ?? []) {
			out.add(norm(tok));
			if (/^\d{4}-\d{2}-\d{2}$/.test(tok)) {
				// 允许「11 月 15 日」这类中文日期写法
				const [, month = "0", day = "0"] = tok.split("-");
				out.add(String(Number(month)));
				out.add(String(Number(day)));
			}
		}
		// 用户原话里「12–13 点」「3 点半」等中文时刻，允许以 HH:MM 形式引用（含下午 +12 的写法）
		for (const m of t.matchAll(/(\d{1,2})\s*(?:[-–—~到至]\s*(\d{1,2})\s*)?[点时](半)?/g)) {
			const minute = m[3] ? "30" : "00";
			for (const h of [m[1], m[2]]) {
				if (!h) {
					continue;
				}
				const hour = Number(h);
				for (const hh of new Set([hour, hour < 12 ? hour + 12 : hour])) {
					out.add(`${String(hh).padStart(2, "0")}:${minute}`);
				}
			}
		}
	}
	return out;
}

export type Audit = {
	checked: number;
	verified: number;
	unverified: Array<string>;
	ok: boolean;
	plan_checks?: PlanChecks | null;
};

/** 逐一核对讲解里的数字是否出现在工具返回的数据中。 */
export function auditNumbers(answer: string, evidence: Array<string>): Audit {
	const allowed = numberSet(evidence);
	const checked: Array<string> = [];
	const unverified: Array<string> = [];
	for (const tok of answer.match(NUM) ?? []) {
		const n = norm(tok);
		if (!n.includes(":") && !n.includes("-")) {
			const v = Number(n);
			if (Number.isInteger(v) && v >= 0 && v <= SMALL_INT_MAX) {
				continue;
			}
		}
		checked.push(tok);
		if (!allowed.has(n)) {
			unverified.push(tok);
		}
	}
	return {
		checked: checked.length,
		verified: checked.length - unverified.length,
		unverified: uniq(unverified),
		ok: !unverified.length,
	};
}

export function toolResultText(result: ToolResult): string {
	return JSON.stringify(result);
}

// ---------------------------------------------------------------- 行程回查

export type PlanChecks = { checks: number; passed: number; failures: Array<string>; ok: boolean };

/** 把行程中的每一站重新与数据库比对：闭馆日、开放时间窗、门票、排队时长、来源是否存在。 */
export function verifyPlan(plan: Plan, repo: Repo): PlanChecks {
	const known = new Set(repo.sources().map((s) => s.id));
	let checks = 0;
	const failures: Array<string> = [];
	const party = plan.request?.party ?? { adults: 0, seniors: 0, children: 0 };
	for (const day of plan.days) {
		const wd = weekday(parseIsoDate(day.date) ?? 0);
		for (const x of day.items) {
			if (x.type !== "stop") {
				continue;
			}
			const poi = repo.poi(x.poi_id);
			if (!poi) {
				checks += 1;
				failures.push(`${x.name} 不在数据库中`);
				continue;
			}
			const name = x.name;
			const dayType = wd >= 5 ? "weekend" : "weekday";
			const expectTicket =
				poi.ticket_adult * party.adults +
				poi.ticket_senior * party.seniors +
				poi.ticket_child * party.children;
			const rules: Array<[boolean, string]> = [
				[!poi.closed_weekdays.includes(wd), `${name} ${day.date} 闭馆`],
				[toMin(x.queue_start) >= toMin(poi.open_time), `${name} 开门前入场`],
				[toMin(x.queue_start) <= toMin(poi.last_entry), `${name} 晚于最晚入场`],
				[toMin(x.end) <= toMin(poi.close_time), `${name} 闭馆后仍在游览`],
				[Math.abs(x.ticket.total - expectTicket) < 0.01, `${name} 门票与数据库不一致`],
				[
					Object.values(poi.queue[dayType] ?? {}).includes(x.queue_min),
					`${name} 排队时长不在数据库中`,
				],
				[Object.values(x.sources).every((s) => known.has(s)), `${name} 引用了不存在的来源`],
			];
			for (const [ok, msg] of rules) {
				checks += 1;
				if (!ok) {
					failures.push(msg);
				}
			}
		}
	}
	for (const sid of plan.sources_used) {
		checks += 1;
		if (!known.has(sid)) {
			failures.push(`来源 ${sid} 不存在`);
		}
	}
	return { checks, passed: checks - failures.length, failures, ok: !failures.length };
}

export { NEED_KEYS };
