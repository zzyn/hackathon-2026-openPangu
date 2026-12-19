# 航班 / 酒店 API 调研

题目要求「自己去 GitHub 上寻找航班、酒店订票适合的 API」。候选如下（基于公开资料整理，**未逐一实测**）：

| 方案 | 类型 | 覆盖 | 优点 | 现场使用的障碍 |
|------|------|------|------|----------------|
| [fast-flights](https://github.com/AWeirdDev/flights)（PyPI `fast-flights`） | 抓取 Google Flights（protobuf 编码查询） | 航班 | 无需密钥，返回航司、起降时间、价格 | 需要访问 Google，境内网络通常不可用；属于抓取，稳定性受页面变动影响；价格币种随地区而变 |
| [Amadeus for Developers](https://github.com/amadeus4dev) 官方 SDK（`amadeus` Python 包） | 官方 REST API | 航班报价、酒店列表与报价 | 航班和酒店都有，数据结构规范 | 需要注册并申请 API Key；测试环境数据有限；海外服务，延迟高 |
| [SerpApi](https://github.com/serpapi) 的 Google Flights / Google Hotels 接口 | 商业搜索 API | 航班、酒店 | 字段完整 | 需要付费密钥 |
| 各大 OTA 开放平台（携程、飞猪等） | 商业合作接口 | 国内航班、酒店 | 国内数据最准确 | 需要企业资质与签约，不适合个人参赛作品 |

## 结论

- 现场是活动网络，赛题考察的是 **Agent 编排能力**（一轮对话自动完成查询、计算、输出），不是数据抓取
- 上表中能直接用的真实接口都依赖境外网络或密钥，演示时不稳定，评测结果也无法复现
- 因此 `travel_data.py` 实现了**与题目签名一致的模拟接口**：
  - 数据是确定性的：同样的输入总是返回同样的结果，评测可复现
  - 价格模型体现了真实规律：按距离定价、周末溢价且低折扣舱少、早晚班更便宜、一线城市酒店更贵
- 替换为真实数据源时，只需让 `search_flight` / `search_hotel` 返回同样的 `Flight` / `Hotel` 数据类，Agent、工具层和前端都不用改

## 若接入 fast-flights 的参考写法（未在本作品中启用）

```python
from fast_flights import FlightData, Passengers, get_flights

result = get_flights(
    flight_data=[FlightData(date="2026-11-18", from_airport="PEK", to_airport="SZX")],
    trip="one-way", seat="economy", passengers=Passengers(adults=1), fetch_mode="fallback",
)
for f in result.flights:   # f.name / f.departure / f.arrival / f.duration / f.stops / f.price（字符串，如 "CN¥1,234"）
    ...
```

`travel_data.CITIES` 中已为每个城市保存 IATA 代码，可以直接用作 `from_airport` / `to_airport`。
