/**
 * Agent 可调用的工具、工具 JSON Schema，以及确定性的参考方案（离线模式与评测基准共用）。
 * 按 Python 版 code/tools.py 逐条移植。
 *
 * 价格安全：calc_budget 只接受航班号 / 酒店 ID，价格从本次会话真实查询过的结果里取，
 * 模型无法编造或改写价格；最终方案以最后一次 calc_budget 的结果为准。
 */
import {
	DataError,
	HIGH_SPEED_RAIL_KM,
	distanceKm,
	searchFlight,
	searchHotel,
	toInt,
	weekdayLabel,
} from "./travel-data.ts";
import type { Flight, Hotel } from "./travel-data.ts";
import { parseTripRequest } from "./trip-parser.ts";
import type { TripRequest } from "./trip-parser.ts";
import {
	WEEKDAY_CN,
	errorMessage,
	fmtG,
	isoDate,
	parseIsoDate,
	prop,
	pyRound,
	pyRound2,
	weekday,
} from "./util.ts";

// 推荐时的时间窗口：去程避开红眼航班；返程尽量安排在最后一天下午之后，保证当天可用
const OUTBOUND_WINDOW: readonly [string, string] = ["07:00", "21:00"];
const RETURN_WINDOW: readonly [string, string] = ["14:00", "21:00"];
// 推荐的酒店档次（豪华型不在差旅推荐范围内，只在查询结果中出现）
const RECOMMEND_TIERS = new Set(["经济型", "舒适型", "高档型"]);

/** OpenAI 兼容的工具定义（与 Workers AI 的 ChatCompletionFunctionTool 兼容）。 */
type ToolSchema = {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: {
			type: "object";
			properties: Record<string, { type: string; description: string }>;
			required: Array<string>;
		};
	};
};

export const TOOL_SCHEMAS: Array<ToolSchema> = [
	{
		type: "function",
		function: {
			name: "parse_trip",
			description:
				"解析用户的一句话差旅需求，返回出发地、目的地、出发/返程日期（已换算为 YYYY-MM-DD）、天数、晚数、预算、事由与注意事项。必须第一个调用。",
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
			name: "search_flight",
			description:
				"查询某天飞往 city 的航班列表（航班号、起降时间、含机建价格），按价格升序。去程和返程各查一次。",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string", description: "到达城市，如 深圳" },
					date: { type: "string", description: "日期 YYYY-MM-DD" },
					origin: { type: "string", description: "出发城市，如 北京" },
				},
				required: ["city", "date", "origin"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_hotel",
			description: "查询 city 的酒店列表（酒店ID、名称、档次、评分、每晚价格），按价格升序。",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string", description: "入住城市" },
					checkin: { type: "string", description: "入住日期 YYYY-MM-DD" },
					nights: { type: "integer", description: "入住晚数，N 天行程 = N-1 晚" },
				},
				required: ["city", "checkin", "nights"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "calc_budget",
			description:
				"核算所选组合的总价：去程机票 + 返程机票 + 酒店每晚价格 × 晚数，并与预算比对。价格按航班号/酒店ID自动取自查询结果。可多次调用比较不同组合，最终方案以最后一次调用为准。",
			parameters: {
				type: "object",
				properties: {
					outbound_flight_no: { type: "string", description: "去程航班号" },
					return_flight_no: { type: "string", description: "返程航班号" },
					hotel_id: { type: "string", description: "酒店ID；不住宿（当天往返）时省略" },
					nights: { type: "integer", description: "入住晚数" },
					budget: { type: "number", description: "预算（元）" },
				},
				required: ["outbound_flight_no", "return_flight_no", "nights", "budget"],
			},
		},
	},
];

export const TOOL_NAMES = new Set<string>(TOOL_SCHEMAS.map((t) => t.function.name));

/** 工具调用失败，message 会作为工具结果返回给模型，让它自行修正参数。 */
export class ToolError extends Error {}

export type HotelInPlan = Hotel & { nights: number; total_price: number };

export interface BudgetPlan {
	outbound: Flight;
	return: Flight;
	hotel: HotelInPlan | null;
	nights: number;
	flight_total: number;
	hotel_total: number;
	total: number;
	budget: number;
	within_budget: boolean;
	remaining: number;
	over_amount: number;
	formula: string;
	cheapest_total?: number;
}

/** parse_trip 返回给模型的内容：解析结果 + 今天、星期、距离等补充信息。 */
export type ParsedTrip = TripRequest & {
	today: string;
	depart_weekday?: string;
	distance_km?: number;
};

/** 工具结果：成功时为对应结构，参数错误时为 { error }。 */
export type ToolOutput =
	| ParsedTrip
	| { count: number; flights: Array<Flight> }
	| { count: number; hotels: Array<Hotel> }
	| BudgetPlan
	| { error: string };

/** 一次规划会话：缓存查询结果，供 calc_budget 按 ID 取价。 */
export class Session {
	trip: TripRequest | null = null;
	lastBudget: BudgetPlan | null = null;
	readonly calls: Array<string> = [];
	private readonly flights = new Map<string, Flight>();
	private readonly hotels = new Map<string, Hotel>();

	constructor(readonly today: number) {}

	/** 执行工具并返回可 JSON 序列化的结果；参数错误返回 { error } 而不抛异常。 */
	run(name: string, args: unknown): ToolOutput {
		this.calls.push(name);
		try {
			switch (name) {
				case "parse_trip": {
					checkArgs(args, ["text"], []);
					return this.parseTrip(String(prop(args, "text")));
				}
				case "search_flight": {
					checkArgs(args, ["city", "date"], ["origin"]);
					return this.searchFlight(prop(args, "city"), prop(args, "date"), prop(args, "origin"));
				}
				case "search_hotel": {
					checkArgs(args, ["city", "checkin", "nights"], []);
					return this.searchHotel(prop(args, "city"), prop(args, "checkin"), prop(args, "nights"));
				}
				case "calc_budget": {
					checkArgs(
						args,
						["outbound_flight_no", "return_flight_no", "nights", "budget"],
						["hotel_id"],
					);
					return this.calcBudget(args);
				}
				default: {
					return { error: `未知工具：${name}` };
				}
			}
		} catch (error) {
			if (error instanceof ToolError || error instanceof DataError) {
				return { error: error.message };
			}
			return { error: `参数不正确：${errorMessage(error)}` };
		}
	}

	private parseTrip(text: string): ParsedTrip {
		this.trip = parseTripRequest(text, this.today);
		const result: ParsedTrip = {
			...this.trip,
			notes: [...this.trip.notes],
			missing: [...this.trip.missing],
			today: `${isoDate(this.today)}（周${WEEKDAY_CN[weekday(this.today)] ?? ""}）`,
		};
		const depart = this.trip.depart_date === null ? undefined : parseIsoDate(this.trip.depart_date);
		if (depart !== undefined) {
			result.depart_weekday = weekdayLabel(depart);
		}
		if (this.trip.origin !== null && this.trip.destination !== null) {
			const km = distanceKm(this.trip.origin, this.trip.destination);
			result.distance_km = pyRound(km);
			if (km < HIGH_SPEED_RAIL_KM) {
				result.notes = [...result.notes, `两地相距约 ${pyRound(km)} km，高铁通常比飞机更省时省钱`];
			}
		}
		return result;
	}

	private searchFlight(city: unknown, date: unknown, origin: unknown) {
		const flights = searchFlight(city, date, origin);
		for (const f of flights) {
			this.flights.set(f.flight_no, f);
		}
		return { count: flights.length, flights };
	}

	private searchHotel(city: unknown, checkin: unknown, nights: unknown) {
		const hotels = searchHotel(city, checkin, nights);
		for (const h of hotels) {
			this.hotels.set(h.hotel_id, h);
		}
		return { count: hotels.length, hotels };
	}

	private calcBudget(args: unknown): BudgetPlan {
		const legs: Array<Flight> = [];
		for (const no of [prop(args, "outbound_flight_no"), prop(args, "return_flight_no")]) {
			const flight = this.flights.get(String(no).trim().toUpperCase());
			if (!flight) {
				throw new ToolError(
					`航班 ${String(no)} 不在查询结果中，请先调用 search_flight 并使用返回的航班号`,
				);
			}
			legs.push(flight);
		}
		const nights = toInt(prop(args, "nights"));
		if (nights === undefined) {
			throw new ToolError(`入住晚数不合法：${String(prop(args, "nights"))}`);
		}
		const budget = Number(prop(args, "budget"));
		if (!Number.isFinite(budget)) {
			throw new ToolError(`预算不合法：${String(prop(args, "budget"))}`);
		}
		let hotel: Hotel | null = null;
		if (nights > 0) {
			const hotelId = prop(args, "hotel_id");
			const id = typeof hotelId === "string" || typeof hotelId === "number" ? String(hotelId) : "";
			hotel = this.hotels.get(id.trim().toUpperCase()) ?? null;
			if (!hotel) {
				throw new ToolError(
					`酒店 ${id || "None"} 不在查询结果中，请先调用 search_hotel 并使用返回的 hotel_id`,
				);
			}
		}
		const [outbound, back] = legs;
		if (!outbound || !back) {
			throw new ToolError("缺少去程或返程航班");
		}
		this.lastBudget = calcBudget(outbound, back, hotel, nights, budget);
		return this.lastBudget;
	}
}

/** 与 Python 函数签名的效果一致：缺少必填参数、出现未知参数时报「参数不正确」。 */
function checkArgs(args: unknown, required: Array<string>, optional: Array<string>): void {
	if (typeof args !== "object" || args === null || Array.isArray(args)) {
		throw new ToolError("参数不正确：应为 JSON 对象");
	}
	const keys = Object.keys(args);
	const missing = required.filter((k) => !keys.includes(k));
	if (missing.length) {
		throw new ToolError(`参数不正确：缺少 ${missing.join("、")}`);
	}
	const unknown = keys.filter((k) => !required.includes(k) && !optional.includes(k));
	if (unknown.length) {
		throw new ToolError(`参数不正确：不支持的参数 ${unknown.join("、")}`);
	}
}

/** 预算 = 去程 + 返程 + 酒店每晚价格 × 晚数，与预算比对。 */
export function calcBudget(
	outbound: Flight,
	back: Flight,
	hotel: Hotel | null,
	nights: number,
	budget: number,
): BudgetPlan {
	const flightTotal = outbound.price + back.price;
	const hotelTotal = hotel ? hotel.price_per_night * nights : 0;
	const total = flightTotal + hotelTotal;
	const hotelPart = hotel ? ` + 酒店 ${hotel.price_per_night}×${nights}晚` : "";
	const within = total <= budget;
	return {
		outbound,
		return: back,
		hotel: hotel ? { ...hotel, nights, total_price: hotelTotal } : null,
		nights,
		flight_total: flightTotal,
		hotel_total: hotelTotal,
		total,
		budget,
		within_budget: within,
		remaining: within ? pyRound2(budget - total) : 0,
		over_amount: within ? 0 : pyRound2(total - budget),
		formula: `机票 ${outbound.price}+${back.price}${hotelPart} = ${total} 元 ${within ? "≤" : ">"} 预算 ${fmtG(budget)} 元`,
	};
}

// ---------------------------------------------------------------- 参考方案（确定性）

const inWindow = (f: Flight, [earliest, latest]: readonly [string, string]) => {
	const t = f.depart_time.slice(0, 5);
	return earliest <= t && t <= latest;
};

function cheapest(flights: Array<Flight>): Flight | undefined {
	let best: Flight | undefined;
	for (const f of flights) {
		if (!best || f.price < best.price) {
			best = f;
		}
	}
	return best;
}

/**
 * 不依赖模型的确定性方案：用于离线模式，也作为评测时判断“预算内方案是否存在”的基准。
 *
 * 规则：去程/返程在时间窗口内选最便宜的航班；酒店在推荐档次中、剩余预算可负担的前提下
 * 选评分最高的（同分取便宜）；若时间窗口内的组合都超预算，则给出全局最省组合并标明超出金额。
 */
export function recommend(trip: TripRequest): BudgetPlan {
	if (trip.missing.length) {
		throw new ToolError(`需求缺少：${trip.missing.join("、")}`);
	}
	const { origin, destination, depart_date: departDate, return_date: returnDate } = trip;
	const nights = trip.nights ?? 0;
	const budget = trip.budget ?? 0;
	if (origin === null || destination === null || departDate === null || returnDate === null) {
		throw new ToolError("需求信息不完整");
	}
	const outs = searchFlight(destination, departDate, origin);
	const backs = searchFlight(origin, returnDate, destination);
	const hotels = nights ? searchHotel(destination, departDate, nights) : [];
	const [firstOut] = outs;
	const [firstBack] = backs;
	if (!firstOut || !firstBack) {
		throw new ToolError("没有可选航班");
	}

	let out = cheapest(outs.filter((f) => inWindow(f, OUTBOUND_WINDOW))) ?? firstOut;
	let back = cheapest(backs.filter((f) => inWindow(f, RETURN_WINDOW))) ?? firstBack;
	const remaining = budget - out.price - back.price;
	let hotel: Hotel | null = null;
	for (const h of hotels) {
		if (!RECOMMEND_TIERS.has(h.tier) || h.price_per_night * nights > remaining) {
			continue;
		}
		// 评分高者优先，同分取便宜（与 Python max(key=(rating, -price)) 一致，并列时保留先出现的）
		if (
			!hotel ||
			h.rating > hotel.rating ||
			(h.rating === hotel.rating && h.price_per_night < hotel.price_per_night)
		) {
			hotel = h;
		}
	}

	const fits = remaining >= 0 && (hotel !== null || hotels.length === 0);
	if (!fits) {
		out = firstOut;
		back = firstBack;
		hotel = hotels[0] ?? null;
	}
	const plan = calcBudget(out, back, hotel, nights, budget);
	plan.cheapest_total =
		firstOut.price + firstBack.price + (hotels[0] ? hotels[0].price_per_night * nights : 0);
	return plan;
}

export function toolResultText(result: ToolOutput): string {
	return JSON.stringify(result);
}
