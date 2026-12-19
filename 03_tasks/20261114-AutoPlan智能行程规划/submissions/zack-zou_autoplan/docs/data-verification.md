# 数据核对清单

`sources` 表中 `kind = official` 的数据，是开发时根据各官网公开规则整理的，**没有在开发时逐条打开官网核对**。本清单列出核对状态和需要人工确认的条目，提交前或更新数据时按清单检查。

## 1. 官网链接可访问性（2026-11-14 用 curl 检查）

| 状态 | 来源 ID |
|------|------|
| ✅ 可访问（HTTP 200） | src_dpm、src_chnmuseum、src_capmuseum、src_teamuseum、src_xixi、src_sensoji、src_skytree、src_meiji、src_tnm、src_tokyo_parks、src_teamlab、src_shibuya_sky、src_tsukiji、src_12306 |
| ⚠️ 连接超时，需人工打开确认 | src_bjparks（gygl.beijing.gov.cn）、src_bj_district（whlyj.beijing.gov.cn）、src_hz_westlake（westlake.hangzhou.gov.cn）、src_zjmuseum（www.zhejiangmuseum.com）、src_bj_taxi（jtw.beijing.gov.cn）、src_bj_subway（www.bjsubway.com）、src_hz_metro（www.hzmetro.com）、src_tokyo_taxi（www.taxi-tokyo.or.jp） |
| ⚠️ 拒绝自动访问（HTTP 403） | src_tokyo_metro（www.tokyometro.jp） |

超时多见于政府网站，可能只是屏蔽了开发机所在的网络，不一定是网址错误；但网址本身也没有经过人工确认。

第二批新增来源（扩充上海与各城市景点时加入）：

| 状态 | 来源 ID |
|------|------|
| ✅ 可访问（HTTP 200） | src_lamatemple、src_yuanmingyuan、src_cstm、src_silkmuseum、src_songcheng、src_tokyotower、src_miraikan、src_sh_district、src_yuyuan、src_shmuseum、src_orientalpearl、src_shanghaitower、src_sstm |
| ⚠️ 连接超时，需人工打开确认 | src_hzbg（杭州植物园）、src_shinjukugyoen（新宿御苑） |

## 2. 需要人工核对的数值

按把握程度从低到高排列。核对后，在 `data/seed/*.json` 中修正数值；如果无法确认，把该来源的 `kind` 改为 `sample`。

| 优先级 | 条目 | 当前值 | 说明 |
|------|------|------|------|
| 高 | 各景点的老人票、儿童票 | 多数按成人票半价填写 | 北京市属公园对 65 岁以上老人有免票政策，国内景点普遍有未成年人优惠，规则各不相同；目前是统一的简化处理 |
| 高 | 杭州出租车运价（src_hz_taxi） | 起步 13 元 / 3 km，续程 2.5 元/km | 已标为 sample，但数值未经确认 |
| 高 | 灵隐飞来峰门票 | 飞来峰 45 元 + 香花券 30 元 | 请核对现行价格及老人、儿童优惠 |
| 中 | 明治神宫开门时间 | 06:20–16:20 | 随日出日落按月调整，取的是 11 月的估计值 |
| 中 | 东京晴空塔、teamLab、SHIBUYA SKY 票价 | 2400 / 3800 / 2500 日元 | 票价随日期和时段浮动，取的是样例价 |
| 中 | 雷峰塔、西溪湿地的冬季开放时间 | 08:00–17:30 | 请核对淡季时间 |
| 中 | 筑地场外市场休市日 | 周日、周三 | 实际是「周日、节假日及部分周三」休市，目前简化为每周三都休 |
| 高 | 第二批新增景点的开放时间、闭馆日与票价 | 见 pois.json 中 bj_lamatemple 起的 20 条 | 按已知公开信息整理，均未核对官网。重点核对：豫园与上海博物馆是否有周一闭馆、东方明珠与上海中心观光票价、宋城门票（含演出）、东京塔与日本科学未来馆票价、新宿御苑冬季开放时间 |
| 中 | 新增城际线路的时长与票价 | 北京↔东京、杭州↔东京、广州、南京各线路 | 时长为常见航程 / 车程的估值，票价为样例，班次号带「样例」前缀，与真实车次无关 |
| 低 | 故宫 | 淡季 08:30–16:30，15:30 停止入场，周一闭馆，成人 40 元 | 与官网公开规则一致的可能性较高，仍建议核对老人票价 |
| 低 | 国博、首博、浙博、茶博 | 周一闭馆、免费预约 | 与公开规则一致的可能性较高 |
| 低 | 北京出租车、地铁运价 | 起步 13 元 / 3 km，续程 2.3 元/km；地铁分段 3–6 元 | 与公开规则一致的可能性较高 |

## 3. 明确为样例的数据（无需核对，但不能当作真实数据使用）

排队时长、步行强度、无障碍 / AED / 停车标注、天气、酒店（虚构名称）、餐厅（虚构名称）、城际班次号与航班价格、上海运价。这些数据在数据库（`kind = sample`）和页面上（「样例」标签）都有明确标注。
