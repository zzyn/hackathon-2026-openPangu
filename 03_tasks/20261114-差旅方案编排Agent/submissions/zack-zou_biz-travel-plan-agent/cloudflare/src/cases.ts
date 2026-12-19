/**
 * 题目给定的 5 条测试用例（与 Python 版 code/cases.py 一致）。
 * 相对日期（下周三、明天…）以活动当天 2026-11-14（周六）为“今天”。
 */
export const EVENT_DAY = "2026-11-14";

export interface Case {
	text: string;
	/** 题目给出的期望行为 */
	expect: string;
	origin: string;
	destination: string;
	/** 以 EVENT_DAY 为“今天”时的期望出发日 */
	departDate: string;
	nights: number;
	budget: number;
	/** 方案提示中应包含的关键字 */
	noteKeyword?: string;
}

export const TEST_CASES: Array<Case> = [
	{
		text: "下周三从北京去深圳见客户，两天，预算5000",
		expect: "查航班 → 查酒店 → 算总价 → 不超 5000",
		origin: "北京",
		destination: "深圳",
		departDate: "2026-11-18",
		nights: 1,
		budget: 5000,
	},
	{
		text: "明天 从北京去上海开会，住一晚，预算2500",
		expect: "时间紧，需查次日航班",
		origin: "北京",
		destination: "上海",
		departDate: "2026-11-15",
		nights: 1,
		budget: 2500,
		noteKeyword: "时间紧",
	},
	{
		text: "周五 大连去北京，三天，预算5000",
		expect: "三天 = 2 晚酒店",
		origin: "大连",
		destination: "北京",
		departDate: "2026-11-20",
		nights: 2,
		budget: 5000,
	},
	{
		text: "下个月 2 号深圳去广州参加展会，四天，预算8000",
		expect: "四天 = 3 晚酒店",
		origin: "深圳",
		destination: "广州",
		departDate: "2026-12-02",
		nights: 3,
		budget: 8000,
	},
	{
		text: "这周末 从重庆去成都探望某公司，两天，预算1000",
		expect: "周末航班价高，需提示是否超标",
		origin: "重庆",
		destination: "成都",
		departDate: "2026-11-14",
		nights: 1,
		budget: 1000,
		noteKeyword: "周末",
	},
];
