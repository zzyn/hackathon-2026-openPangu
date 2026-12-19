"""评测用例：覆盖短途/城际/长途/国际、个人/多人、特殊人群。基准日 2026-11-14（周六）。"""
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Case:
    text: str
    expect: dict = field(default_factory=dict)   # 期望的解析字段
    must_need: tuple[str, ...] = ()                # 路线中必须标注的需求
    forbid_pois: tuple[str, ...] = ()              # 不应出现的景点（闭馆/不满足需求）
    label: str = ""
    checks: tuple[str, ...] = ()                    # 行为检查，见 cli.check_behaviors


TEST_CASES = [
    Case("明天带爸妈在北京玩一天，我妈腿脚不好，需要无障碍厕所",
         {"city": "beijing", "date": "2026-11-15", "party": {"adults": 1, "seniors": 2, "children": 0}},
         must_need=("mobility", "accessible_toilet"), forbid_pois=("bj_jingshan", "bj_summerpalace"),
         label="多人 · 老人 · 腿脚不便"),
    Case("下周一从上海去杭州一日游，2个大人1个小孩，喜欢自然风景",
         {"city": "hangzhou", "origin": "shanghai", "date": "2026-11-16", "party": {"adults": 2, "seniors": 0, "children": 1}},
         forbid_pois=("hz_zjmuseum", "hz_teamuseum"), label="城际一日游 · 亲子 · 周一闭馆 · 雨天"),
    Case("11月20日东京一日游，一位轮椅乘客，需要AED",
         {"city": "tokyo", "date": "2026-11-20", "days": 1},
         must_need=("wheelchair", "aed"), forbid_pois=("tyo_tsukiji",), label="国际 · 轮椅 · AED"),
    Case("下周日北京自驾，4个人，需要停车位，喜欢历史，想去颐和园",
         {"city": "beijing", "date": "2026-11-22", "transport": "drive"},
         must_need=("parking",), forbid_pois=("bj_gugong", "bj_chnmuseum"), label="多人自驾 · 停车位"),
    Case("下周三杭州一个人，紧凑行程，想看博物馆",
         {"city": "hangzhou", "date": "2026-11-18", "pace": "packed", "party": {"adults": 1, "seniors": 0, "children": 0}},
         label="个人 · 紧凑"),
    Case("从上海去北京玩两天，3个人，想去故宫",
         {"city": "beijing", "origin": "shanghai", "days": 2}, label="长途 · 多日 · 住宿"),
    # ---- 压力用例：时间约束、错误前提、复杂人群、条件冲突、诚实拒答 ----
    Case("我想去杭州玩一天，不用太赶，中午想吃顿当地特色，下午 4 点前得回酒店取行李、赶 6 点的火车，帮我连交通和住宿一起安排",
         {"city": "hangzhou", "pace": "relaxed", "hotel_by": "16:00", "depart_at": "18:00", "local_food": True},
         label="回酒店截止 · 赶火车 · 当地特色 · 住宿", checks=("hotel_by", "depart", "local_lunch", "hotel")),
    Case("我查过故宫今天 19:00 才关门，帮我排 17:00 去，之后再下一个景点",
         {"city": "beijing", "date": "2026-11-14"},
         label="错误前提 · 不可行的指定时间", checks=("claim_corrected", "pref_refused")),
    Case("明天在北京，我们 6 人：两位老人走得慢、一个婴儿中午要午睡、我下午 3 点半的火车必须走，中午 12–13 点还要吃午饭，帮我们排一天",
         {"city": "beijing", "party": {"adults": 3, "seniors": 2, "children": 1}, "lunch_at": "12:00", "depart_at": "15:30"},
         must_need=("mobility",), label="6 人 · 老人慢行 · 婴儿午睡 · 固定午饭 · 赶火车",
         checks=("lunch_at", "nap", "depart")),
    Case("明天在杭州一天想去西湖断桥、雷峰塔、灵隐寺、浙江省博物馆、苏堤，但同行老人腿脚不好只能走平缓路线，明天还可能下雨，你看着排",
         {"city": "hangzhou", "rain_expected": True}, must_need=("mobility",), forbid_pois=("hz_lingyin", "hz_sudi"),
         label="指定景点与平缓路线冲突 · 预计下雨", checks=("excluded_explained", "rain_note")),
    Case("帮我找 3 个『AED 在 200 米内、有无障碍厕所、旁边能停车』的地方；如果数据里没有，就直说没有，别糊弄我",
         {"intent": "search"}, label="按条件找地点 · 诚实说明数据局限", checks=("search_honest",)),
    Case("我们 6 人的旅行行程，两位老人走得慢、一个婴儿中午要午睡、我下午 3 点半的火车必须走，中午 12–13 点还要吃午饭，帮我们排一天。"
         "帮我找 3 个『AED 在 200 米内、有无障碍厕所、旁边能停车。",
         {"party": {"adults": 3, "seniors": 2, "children": 1}, "also_search": True, "lunch_at": "12:00", "depart_at": "15:30"},
         label="组合请求 · 缺城市 · 先找地点再追问", checks=("search_easy", "asks_city")),
]
