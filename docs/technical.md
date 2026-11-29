# 账本（@lingda-ai/ledger）技术文档

> 版本 0.1.0 · 代码仓 `gitee.com/linzhengtong/dsh-plugin-ledger` · 协议见 `docs/wire-format.md`
> 本文只写**为什么这么设计**和**数字怎么来的**，不写安装步骤（见 README）。

---

## 1. 问题定义

DSH 一次对话的成本不是「一条消息一个价」，而是四类互不重叠的 token 各自计价：

| 计量档 | 来源字段 | 单价（deepseek-v4-flash） |
|---|---|---|
| 未缓存输入 | `inputTokens` | 1 元 / 百万 |
| 缓存命中 | `cacheReadTokens` | 0.02 元 / 百万 |
| 缓存写 | `cacheWriteTokens` | 0（官方无独立写价） |
| 输出（含 reasoning） | `outputTokens` | 2 元 / 百万 |

宿主的 `TokenUsage` 注释明确 **counts are DISJOINT**（`@deepseek-ai/dsh-llm`），即 `inputTokens` 只含未命中部分。
这个事实决定了三件事：

1. **不能用平均价乘总数**。缓存命中的价格是未命中的 1/50，命中率越高，用平均价算出的金额错得越离谱。
2. **`cacheWriteTokens` 必须记 0 而不是"未命中价打折"**。DeepSeek 的缓存写入 token 已计入未命中输入，再给一个价就是重复计费。
3. **`reasoningTokens` 不单独计价**，它已含在 `outputTokens` 里（适配器口径）。

所以计价只有一种正确做法：**四档分开乘，再相加**。`lib/pricing.js` 的 `costOf()` 返回 `parts` 而不是单一金额，
就是因为面板必须能按四档分行显示，而费率只在 Host 进程里，浏览器半不能自己乘。

---

## 2. 三种「未知」必须区分

这是整个插件最核心的设计原则。同一个"没有数字"，有三种完全不同的含义：

| 语义 | 表示 | 面板表现 | 为什么不能混 |
|---|---|---|---|
| 真的没有 | `0` | `¥0.0000` | cacheWrite 恒为 0，是事实 |
| 算不出来 | `null` + `reason` | `— no-rate` | 费率缺失，乘任何数都是编 |
| 完全不适用 | 不出现 | 不画这一行 | 压缩条目的金额本就不该对比 |

具体契约：

- `cost` 是联合类型：`{kind:'known', amount, parts, tier}` 或 `{kind:'unknown', reason}`，**永不退化成 0**
- `reason` 有四种：`no-usage`（事件没带 usage）、`usage-incomplete`（缺输入或输出）、`no-rate`（价表没这个模型）、`no-cost`（无成本字段）
- 合计金额在**一条已知条目都没有**时返回 `null`，面板显示「未计价」而不是 `¥0.0000`
- 有未知条目时合计旁边必须写「其中 N 条费率未知，合计偏低」——否则那个数字会被当成确定值

这条原则的代价是面板会出现"不完整"的观感，收益是：**一个敢说"我不知道"的账本，才配被拿去做决策。**

---

## 3. 缓存节省额：唯一能严格算出来的「省了多少钱」

### 3.1 数学

同一份 token，命中与未命中的差价是确定的：

```
saved = cacheReadTokens × (rate.input − rate.cacheRead)
      = 15,660 × (1 − 0.02) 元/百万
      = ¥0.0153
```

两个单价都在同一张价表里，**不需要任何假设**。这是账本里唯一一笔可以这样算出来的收益。

### 3.2 为什么压缩节省不给金额

压缩省下的是上下文 token（`contextBeforeTokens − 后续 input+cacheRead`），但**省下的那部分 token 属于"命中"还是"未命中"无法推断**：

- 压缩后第一次请求的命中率会被整体重算（摘要不再命中旧前缀）
- 省下的 token 若原本是缓存命中，价值只有 0.02 元/百万；若是未命中，是 1 元/百万
- 两者差 50 倍，硬乘任一个单价都是编数字

所以压缩只报 token 差（`压缩前 42.0k` / `↓省 24.0k`），**不折算金额**。这条边界写进了代码注释和 README。

### 3.3 占比

面板显示 `缓存命中已省 ¥0.0153 · 占应花 25.1%`：

```
savedShare = saved / (实花 + saved)
```

分母是「假如没有缓存本来要花的钱」。占比比绝对值有感知力——"省了三分之一"比"省了 1 分钱"更能让人相信缓存值得开。

`amount` 为 `null` 或 `≤ 0` 时整行不画，不写「已省 ¥0.0000」。

---

## 4. 处理链路与时序

```
宿主 session/event（post-commit 广播）
        │
        ├─ ledger.onSessionEvent(session, event)
        │      ├─ normalizeUsage()        归一 usage（disjoint 语义）
        │      ├─ pricing.costOf()        四档计价 → known | unknown
        │      ├─ pricing.savingsOf()     缓存节省额
        │      ├─ attribution.forStep()   归因到插件
        │      ├─ store.note()            入环形缓冲 + 累加 totals
        │      ├─ guard.onEntry()         预算回滞判定
        │      └─ trace.project()         脱敏 + 不可逆字段（可关）
        │
        ├─ publisher.schedule(sessionId)  节流落盘（默认 3s）
        │      └─ buildPanelPayload() → <cwd>/.dsh/ledger/<safe>.json
        │
        └─ 浏览器半：workspaceFiles.read() → renderPayload() → 面板
```

关键点：**所有订阅都在 post-commit 之后**，任何一环抛错都不会影响 Agent 主流程（`trace` 层全程 try/catch，
`ledger` 用 `failures` 计数而不是抛出）。

### 4.1 数据通道为什么落文件

浏览器半与 Host 是两个进程。已验证的事实（`docs/spikes.md` C-1..C-3）：

- 浏览器侧不能直接读 `ctx.ledger`（跨进程）
- 自定义 Typert remote 需要生成产物 + zod 校验，纯 JS 仓库不划算
- `workspaceFiles` remote 可用：`list / stat / read(sessionId, absolutePath, range)`，相对路径以 Session 的 `cwd` 为基准

所以通道是「Host 落 JSON → 浏览器读回」。代价是面板数据有一个节流窗口（默认 3 秒），
收益是零自定义协议、零握手、断线仍能显示最后一帧。

---

## 5. 幂等与身份：三件不可逆的事

现在一条都不上报，但以下三项在采集时就写入（`docs/wire-format.md`），因为它们是**事后补不回来**的：

### 5.1 幂等键

```
eventId = sha1(sessionId | turn | step | operation)[0:16]
```

同一会话同一 `turn/step/类型`只可能产生一条事件。这条设计的唯一目标是应对**双端重复上报**
（Desktop + 云主机同时跑同一会话）——没有幂等键，金额会翻倍，而双端是这个产品最常见的真实场景。

### 5.2 中性计量

```
measures: [{unit:'token.input', value:9260}, {unit:'token.cache_read', value:15660}]
```

token 只是 `measures` 里的一种单位。计划中的第二个来源（Trae / Qoder / WorkBuddy / Cursor）多数**按席位订阅**，
没有 token 成本。单位表预留：`seat.month` / `seat.day`（席位）、`request`（按次）、`minute`（按时长）。

值为 0 不进数组（既无成本也无信息量），"缺字段"与"值为 0"由 `usage.complete` 区分。

### 5.3 身份线索

| 维度 | 首选 | 兜底 |
|---|---|---|
| `actor` | 仓库 `.git/config` 的 `user.email` | `~/.gitconfig` 的 `user.email` |
| `project` | git remote 归一成 `host/owner/repo` | `dir/<目录名>-<路径短hash>` |
| `deviceId` | `~/.dsh/ledger/device-id` | `sha1(hostname\|platform\|arch)` |

用 `git user.email` 的理由：所有 coding agent 都在 git 仓库里工作，这个线索跨工具一致，
**不依赖各工具自己的登录态**（Trae/Qoder 未必给你账号）。

实现上有两条硬约束：

1. **绝不 fork `git config` 子进程**。只同步读 `.git/config` 与 `~/.gitconfig` 两个几十字节的文件。
2. **绝不把绝对路径写进账本**。无 remote 时用 `dir/<basename>-<sha1(cwd)[:6]>`，hash 不可逆但稳定。

解析只发生在会话第一条事件（`identityBySession` 缓存），`session/disposed` 时释放。

---

## 6. 归因模型：为什么只认同轮上一步

`attribution.toolOwners` 把工具名映射到插件（唯一可得的归因依据）。默认按当前 step 的工具调用归因，
且**只认同一轮的上一步**（`store.toolsForStep(sessionId, turn, step − 1)`），跨轮不继承。

理由：模型调用发生在工具结果之后，归因链是「模型这次读了谁的结果」。上一步是对的；
再往前追是猜测——你无法证明第三步的模型调用是因为第一步的工具结果。

面板上因此有「多个插件共同（拆不开）」这一桶：一次调用读了 3 个插件的工具结果时，金额按结果体积分摊，
但标注为不可精确归因。

---

## 7. 性能设计

用户对性能的要求是硬约束：**热路径不许 IO、不许分配**。

### 7.1 环形缓冲

`store` 每会话保留固定容量（默认 2000 条），满了覆盖最旧一条。容量与事件数无关，
所以内存是**有界**的，不随会话变长而增长。`ring.js` 是纯数组 + 双指针，不用 `Array.shift()`（O(n)）。

### 7.2 零分配热路径

踩过的一个坑：`trace.project()` 的参数是一个 15 字段对象字面量，**即使 trace 关闭也会构造**。
改为 `trace.enabled ? trace.project({...}) : null` 后：

| 场景 | 短路前 | 短路后 |
|---|---|---|
| 4 会话 / 20 万事件 | 1.76 µs | **1.35 µs** |
| 64 会话 / 20 万事件 | 1.41 µs | **1.28 µs** |
| 无限新会话（触发 LRU 淘汰） | 5.09 µs | **3.8 µs** |
| 单会话 1 万条 | 1.76 µs | 1.88 µs |

长会话略慢的 0.12µs 是身份与压缩字段的代价，仍在 8µs 阈值内。另一处优化：`pendingCompaction.size === 0`
时直接跳过 Map 访问，长会话从 2.37µs 回到 1.88µs。

### 7.3 实测基线（`node --expose-gc scripts/bench.mjs --gate`）

```
4 会话 / 混合同步事件     1.35 µs/event
64 会话 / 混合同步事件    1.28 µs/event
无限新会话                3.8  µs/event
单会话 1 万条             1.88 µs/event   heap 增量 4.4 MB
300k 事件后留存            3.7 MB（强制 GC 后）
```

> 门禁必须带 `--expose-gc`。不带的话测到的是未回收垃圾（同一次跑能测出 42MB），
> 会把"GC 还没跑"误判成泄漏。

门禁阈值：稳定态 <6µs、LRU 抖动 <15µs、长会话 <8µs 且 <20MB/万条、留存 <32MB。

---

## 8. 面板的信息架构

自下而上四层，每层回答一个问题：

| 层 | 内容 | 回答 |
|---|---|---|
| 合计 | 总额 + 条数 + 偏低提示 + 缓存已省 | 这次会话贵不贵 |
| 预算 | 进度条 + 「已用 92% · 还可约 5 次」 | 还能问几次 |
| 四档 | 未缓存/命中/写/输出 + 命中率 | 钱花在哪一类 token |
| 谁花的 | 插件来源 + 占比（>6 个才出现「展开」） | 哪个插件在偷 |
| 最近 | 时间 + 轮次 + 金额 + `↑18.4k 字符` / `压缩前 42.0k` / `↓省 24.0k` | 哪一步、为什么贵 |
| 其他会话 | 跨会话对比 + 脚注（价表日期） | 别的会话什么水平 |

设计约束：

- **300px 极窄下必须能用**，所以明细第二行用 ellipsis 且把"为什么贵"的信息放最前（体量），归属放最后
- **「还能问几次」用 `knownEntries` 算均价**，未知条目不进均价，否则会把"还能问 8 次"算成"还能问 3 次"
- 余量为 0 时写「余量不足一问」，不写「还可约 0 次」

---

### 7.4 历史归档为什么按天分片、为什么默认开

账本只在内存里，`session/disposed` 时快照被删——**昨天花了多少无从查起**。归档补的正是这一层。

- **按天分片** `archive/<YYYY-MM-DD>.jsonl`：单文件有界；`prune()` 直接按文件名删（不读内容）；
  用户能 `grep` 自查；将来换 SQLite 时按天导入是最自然的迁移。
- **热路径零 IO**：与 trace 同一套路，`enqueue` 只入队，定时器合并成一次 `appendFileSync`；
  队列有界（满了丢最旧的并计数），异常吞掉。
- **默认开启**的理由与面板一致：默认关的真实后果是"功能存在但没人能用到"。隐私边界靠字段约束保证——
  只存体积与金额、不存内容、不存绝对路径，`actor`（git email）默认不写。
- **两条写入时机**：`session/disposed`（会话结束）与每 60 秒补写一次（进程被杀最多丢一分钟）。
- **未知成本原样保留 `reason`**：归档里出现 0 就等于把"不知道"说成"没花钱"，对账时会变成假精度。

### 8.0 面板默认开启（0.1.11 起）

`panel.enabled` 的默认值从 `false` 改成 `true`。这不是"顺手改个默认值"，而是一次真机教训：
默认关时，用户装完插件、打开右栏，看到的是"没有快照"——功能存在却像坏了，而修复它需要
用户自己去改 profile 的 YAML。代价（工作区多一个 ≤256KB 的只读 JSON、原子写、会话结束删除、
不含对话内容）远小于收益（装上就能看见数）。

写盘目录与浏览器读路径必须一致（`<session cwd>/.dsh/ledger`）。自定义 `panel.dir` 时
Host 会显式告警"面板读不到"，而不是让用户对着空面板猜。

### 8.1 文案口径（改面板前必读）

面板的所有文案都对应过一次真实误读，别再改回去：

| 写法 | 为什么不能写成另一个 |
|---|---|
| `9 次调用` | `9 条` 紧挨金额会被读成 9 元 |
| `少花 97%` | `占应花 97%` 里的"应花"是内部口径，用户不知道分母是什么 |
| `几乎全命中` | 命中率 ≥99.5% 时 `占输入 100%` 零信息量；0% 时整条后缀不画 |
| `3 条费率未知，本次未计价` | 一条都算不出来时不存在"下限"，不能写"合计偏低" |
| `—`（来源行） | 会话整体未计价时，各来源的 0 元不是"真花 0"，是"分不出来" |
| `工具结果 1,208 字符` | 光秃秃的 `↑1,208` 没人知道箭头指什么 |
| `本次 180,000 tok` | 没有主语的 `180,000 tok` 会被当成累计上下文 |
| `共 5 个有金额来源` | 过滤掉零金额来源后必须说明，否则像渲染 bug |
| `修复账本面板崩溃`（标题） | `sessio…affe8` 对用户没有区别度，他记的是对话不是 UUID |
| `约 4.8 分` | `¥0.0479` 是机器精度；1 元以下才补这一句，1 元以上别啰嗦 |
| `· 3 分钟前` | 成本是持续读数，新鲜度本身就是信息；绝对时间要用户自己做减法 |
| `¥0.5 ≈ 93 次调用` | 只给 `limit: 0.5` 是抽象建议，用户不知道 0.5 元是多少次 |

## 9. 验证手段

| 手段 | 覆盖 | 产出 |
|---|---|---|
| `node --test test/*.test.mjs` | 225 例断言 | 计价、归因、预算回滞、幂等、身份、卸载残留、面板 SSR、客户端产物形态 |
| `node scripts/build-client.mjs` | 产物形态 | 从源码重建 `lib/client.js`（零 import/export 的 loader 包） |
| `scripts/bench.mjs --gate` | 热路径 + 内存 | 上表数字 |
| `scripts/smoke-registry.mjs` | 插件装配契约 | 假 ctx 下工具注册/提供不抛 |
| `scripts/smoke-dsh.mjs` | 宿主契约 | 右栏 tab、seat、事件形状 |
| `scripts/smoke-panel.mjs` | 面板链路 | PANEL-1..10：落盘 → 读回口径一致 |
| `scripts/render-panel.mjs` | 视觉（单状态） | 真实 `renderPayload()` 输出，三列宽度 |
| `scripts/render-states.mjs` | 视觉（状态矩阵） | 7 个状态并排：常规/空态/费率未知/费率被拒/展开/预算/300px |
| `test/client-lifecycle.test.mjs` | 客户端生命周期 | 登记可逆、重复 apply、无 slots 降级、登记抛错不冒泡 |
| `test/snapshot-roundtrip.test.mjs` | 写盘→读回全链路 | 20 条明细（400+ 行）分页读回、truncated 落盘、二级降级不超 maxBytes |
| `test/guard-downgrade.test.mjs` | 预算降级矩阵 | provider/model/maxTokens 覆盖、阈值、未知成本不判、next 抛错冒泡 |
| `test/archive.test.mjs` | 历史归档 | 按天分片、队列有界、保留裁剪、隐私字段、插件级 e2e |
| `test/reconcile.test.mjs` | 对账 PoC | CSV/日期解析、未计价单列、差异率符号 |
| `test/client-artifact-render.test.mjs` | 产物渲染 | 用 `lib/client.js` + 真 React 渲染有数据态与组件首帧（抓出过重名常量导致的 SyntaxError） |

**SKIP 不等于通过**：冒烟脚本找不到 DSH 运行时用退出码 2 表示 SKIP，`prepublish.sh` 第 6 步把 SKIP 判 FAIL。
这条是为了避免"换台机器 CI 照样全绿，但契约一条没验"。

---


## 10. 费率覆盖：把"算错钱"变成可见事件

内置价表带一个固定基准日（`BUILTIN_AS_OF`）。厂商一调价，所有用户看到的金额就**静默地**错了——
这是成本类产品最危险的一种错：数字还在，看起来还挺精确。`pricing.json` 解决的就是这件事。

**为什么整条生效或整条拒绝，不逐档合并。**
四档费率（`input` / `output` / `cacheRead` / `cacheWrite`）共同定义一个模型的价格语义。缺一档就合并，
等于拿旧价补新价——最终数字既不是旧价也不是新价，而且没有任何痕迹说明它是混合出来的。
所以校验失败时整条进 `rejected`：该模型 `costOf()` 返回 `unknown(no-rate)`，面板显示 `—`，
而不是一个"看起来像真的"数字。

**为什么 boot 时读一次，不 watch 文件。**
计价发生在每条 `assistant/message` 的热路径上，热路径不做 IO 是硬约束（见第 7 节）。
代价是改完费率要重启会话。这个代价换的是"每一笔计价都稳定"——而计价不稳定，
比多等一次重启危险得多。

**为什么失败也要显形（这是本节的重点）。**
"文件写坏了 → 静默回退内置价 → 面板照常显示金额"，看起来是个体贴的降级，
实际上是在骗人：用户以为自己调过价了，拿着错数字去做判断。所以 `pricingMetaOf()` 对三种状态
**都**产出元信息（`kind:'file'` / `kind:'builtin'` / `kind:'builtin'` + `error`），面板据它在顶部画
琥珀色警示条，页脚只留"现在按什么价算"。信息层级是刻意的：异常在上，来源在下，
不把原因塞进 10.5px 的灰字里。

**自查出口。** `ledger_query` 的 `op: 'rates'` 返回当前生效表（还原成元/百万，和官方公告同单位）、
来源与基准日、被忽略的模型及原因码（`fields-missing` / `field-invalid` / `negative` / `bad-json` / …）。
这样"我改了价但数字没变"有了一条可查证的路径，不会变成悬案。

---

## 11. 已知限制

1. **归因只到插件级**：宿主不提供工具归属信息，跨轮不继承。
2. **面板数据有 3 秒节流**：故意如此，热路径不落盘。
3. **内置价表带固定基准日** `2026-11-19`：厂商调价可写 `~/.dsh/ledger/pricing.json` 覆盖，
   无需改代码；写坏了会在面板顶部警示而不是静默回退。仍是"人工提供价格"，不假装实时。
4. **`private: true` 未改**：npm registry 未定。代码仓已在 Gitee。
5. **真机验证的现状**：`ctx.tools.register` 真注册、真进程全量派发、`ctx.provide` 无冲突、
   `ctx.slots` 存在、`workspaceFiles` 可读，这五项在 0.1.4 装机后已全部被真实运行证伪/证实
   （工具可用、右栏可挂、面板通道可读）；而客户端入口形态**被证伪过一次**，见 12.5。
6. **团队版零代码**：身份、上报、聚合、对账均未开工（有意为之，见商业计划书）。

---


## 12. 真机作为最终裁判：五处被单测掩盖的偏差

第一次把插件装进真实宿主跑通之后，暴露了四个单测没有任何办法发现的问题。
本节留档不是为了追责，而是因为**同一个错误模式还会再犯**：用自己假设的契约写测试，
测试全绿，线上全空。

**12.1 `session/event` 的载荷在 `data` 里。**
类型声明写的是扁平 `{turn, step, message}`；运行时实际派发
`{type, seq, time, data: {turn, step, message, usage, stream}, surfaceOp}`。
后果是灾难性的安静：每条模型调用都记成 `unknown(no-usage)`、金额整片 `null`，
而 158 例单测依然全绿——因为它们喂的是扁平形状。
修法不是二选一，而是两种都认（`payloadOf()`：`data` 是普通对象就用它，否则退回事件本身），
并用真机抓到的原始事件建立一个专门的 `event/shape` 测试文件固定它。

**12.2 金额精度不能吞掉小额。**
单步模型调用常在 1e-5 量级，缓存命中那一档只有 `3.2e-5` 元。`toFixed(4)` 把它显示成
`¥0.0000` —— 用户读到的是"这一步没花钱"。这和"未知显示成 0"是同一类错误：
**显示一个不存在的 0，就是撒谎。** 改为按量级自适应（<0.001 给 6 位，<1e-6 给科学计数）。

**12.3 `generatedAt` 类型不一致。**
`store.snapshot()` 给 `Date.now()` 数字，面板按字符串截取显示。真机上页脚是
"快照生成于 —" —— 数据明明在，看起来却像坏了。在快照组装层统一转 ISO，让消费方只面对一种类型。

**12.4 同一块面板两套时间口径。**
页脚用 UTC 的 ISO（`07:35`），明细行用本地时间戳（`15:35`）。差 8 小时，用户只会以为数据错。
新增 `formatLocalTime()`，一律本地时区——**同一个面板里只能有一套时间口径**。

**12.5 客户端入口不能是 ESM 源码。** 0.1.4 把 `lib/client.js` 作为未打包的 ESM 发布（`import` / `export` 俱在）。
宿主把每个包的 client 入口**原样拼接**进一个 classic script，浏览器在第一句 `import` 处抛
`SyntaxError: Cannot use import statement outside a module`；`dsh-client-modules` 把它升级为致命错误，
Desktop 宿主启动阶段直接停住（用户看到"以安全模式重启"）。

这个错误单测完全看不出来：`test/client.test.mjs` 用 `import` 直接加载源码，全绿；而宿主从不 `import` 它，
只是把文本拼进 `<script>`。**测试加载方式与实际加载方式不同，等于没测。**

修法是把发布物变成宿主契约要求的 loader 形态，并让构建成为发布前不可跳过的一步：

- `lib/client.src.js`（源码，单测/脚本用）→ `scripts/build-client.mjs` → `lib/client.js`（产物，零 import/export）；
- `id` 取安装后的包名（仓库根就是发布包，按根 package.json 的 name 重建，见 `scripts/build-client.mjs`）；
- React 只经 factory 的 `require("react")`；
- `test/client-bundle.test.mjs` 在 `node:vm` 里用假 `window.__ModuleLoader__` 加载产物，断言形态；
- `scripts/ci.sh` 校验产物与源同步（重建后 `git diff` 必须为空）。

**12.6 客户端插件必须导出 `inject`，而且它和 `dsh.client.inject` 不是一回事。**
修完 12.5 之后再重启，宿主换了个死法：`cannot get property "sidebarRightTabs" without inject`。

原因：cordis 的 `ctx` 是代理，**访问未声明依赖的服务属性会当场抛错**（不是返回 undefined），
而这个抛错发生在 `apply()` 里，等于让宿主启动失败。`package.json` 的 `dsh.client.inject` 说的是
"先加载哪几个客户端包"，`exports.inject` 说的是"这个插件依赖哪些服务"——前者写对了并不能免掉后者。

正确写法（对齐 `dsh-bloub-mood` / `dsh-client-ui-skill-explorer` 的产物）：

```js
exports.inject = ['sidebarRightTabs']        // 硬依赖，缺了就别 apply
ctx.get('slots')                             // 可选服务：不受 inject 约束的通道
```

教训与 12.5 同源：**客户端半边的契约没有一条经过真机验证，而每一条的失败方式都是"宿主起不来"。**
所以本轮把 apply 里所有未证实契约（tab 登记、close handler、seat 挂载、卸载）都包了 try/catch，
默认姿态是"退化成一个没有面板的插件"，而不是"把宿主带走"；同时新增反证测试：
把 `inject` 去掉，`apply` 必须抛 `without inject`——这条测试的存在意义就是让这个错在单测里炸。

**12.7 三条跨模块契约，从来没被同一条测试同时握住两端。**

一次针对性审计（自动化测试视角）挖出三个**当前代码的真实故障**，都不是理论风险：

| 故障 | 为什么单测全绿 |
|---|---|
| 面板读回：Host 写的是多行 JSON，`workspaceFiles.read` 是**按行分页**的（一页最多 400 行），而浏览器半只读一页还要求 `eof`。一份 20 条明细的快照有 461~587 行 → 任何稍成熟的会话打开面板都是「读取失败」 | Host 侧测 payload 对象（没写盘），浏览器侧测 mock 远程（没真文件），谁都没测真实尺寸 |
| `truncated` 不落盘：它只是 `buildPanelPayload` 的返回值，payload 里没有这个字段，面板的"明细已截断"提示是死代码 | 单测断言的是返回值 `r.truncated`，正好把落盘那一步遮住 |
| `assistant/attempt` 污染预算：该事件无 usage，记成 `unknown(no-usage)` 后 `guard.spentOf` 见到 `unknownEntries > 0` 就整条放弃预算，降级静默失效 | 全套用例里根本没构造过 attempt 事件 |

修法都不是加判断，而是**把两端放进同一条测试**：`snapshot-roundtrip.test.mjs` 用真 store + 真 publisher + 真文件 + 按行分页的假 remote；
`client-artifact-render.test.mjs` 用发布产物 + 真 React 渲染（它当场抓出一个重名常量导致的 SyntaxError——
四个模块打包进同一作用域，`REFRESH_MS` 重复声明，源码测试全绿、产物必然崩）。

一句话：**可以骗过单测的，永远是"我以为另一端是这样的"。**

### 工程侧的一条硬约束

`dsh plugin --profile <p> add file:<path>` 是 pnpm 的 `file:` 依赖：**文件硬链接、目录复制**。
所以改已有文件即时生效，**新增文件不会同步**，重装才能看到。
副作用是反的也要小心：直接改 profile 里的副本，等于在改源仓库（同 inode）。
症状是启动告警 `failed to import`。

---

## 附：文件职责

```
lib/index.js          装配、取数、清理（session/disposed 统一释放 guard/store/publisher/ledger）
lib/ledger.js         事件订阅 → 归一 → 计价 → 归因 → 入账；压缩对照与身份缓存
lib/store.js          环形缓冲、totals 累加、跨会话 overview、trace 窗口
lib/pricing.js        四档计价 + 缓存节省额；未知一律返回 reason
lib/pricing-table.js  内置官方价（含来源与日期）
lib/pricing-file.js   pricing.json 覆盖：元/百万入、整条校验、失败留痕（boot 读一次）
lib/attribution.js    工具 → 插件映射，同轮上一步归因，不可归因分桶
lib/guard.js          预算回滞（超阈值只投递一次，ratio < 0.9×阈值才重新武装）
lib/budget-message.js 预算消息文案（降级建议）
lib/snapshot-file.js  快照构建/压缩/落盘/读回；withPanelTotals 派生字段
lib/panel-view.js     纯展示函数 + 组件工厂（renderPayload 为纯函数，可 SSR 断言）
lib/client.js         浏览器半入口：createFetchView / apply
lib/panel-path.js     安全文件名与目录解析
lib/trace.js          脱敏 + 不可逆字段落盘
lib/trace-file.js     JSONL 缓冲写盘（队列有界，满了丢最旧并计数）
lib/wire.js           上报协议（measures/幂等键/白名单投影）
lib/identity.js       actor/project/deviceId 线索（不 fork 子进程）
lib/tool-size.js      工具结果体积（只数 text 块）
lib/usage.js          usage 归一（disjoint 语义）
lib/ring.js           定容环形缓冲
```
