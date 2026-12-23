# dsh-go-pool-fallback

> 把多个 OpenCode Go 订阅合并成一个配额池：按剩余额度自动轮转，额度耗尽自动切官方 API，恢复后自动回到订阅，并在 DSH 设置页里给出实时额度面板。

A DSH (DeepSeek Harness) plugin that pools several OpenCode Go subscriptions into one quota pool —
automatic account rotation, metered-API fallback, automatic resume, and a live quota panel in Settings.

---

## 它解决什么

订阅额度有三个坑，这个插件每个都堵了一遍：

1. **三层窗口会突然撞墙**：5 小时 / 每周 / 每月各自有上限，任一档到 100%，请求直接失败。
2. **多号要手动换 key**：换完还得记得换回来，忘了就 401。
3. **号会到期**：订阅一停，key 立刻失效，所有请求一起挂，而且报错是 401 不是 429，看日志容易误判。

插件做的事：**在 provider 层只改一个凭据槽位的值**，把请求从一个账号挪到另一个账号，然后把额度耗尽和订阅到期两种情况分开处理。

---

## 为什么是 N 个 $10，而不是 1 个 $40

这类"包月换模型额度"的定价，`$/额度` 的杠杆是**递减**的：

| 套餐 | 月费 | DeepSeek V4.1 Flash 月限额 | 每美元换到的额度 |
|---|---|---|---|
| Go | $10 | $80 | **8.0×** |
| Go Plus | $40 | $160（2×，而非 4×） | 4.0× |
| Go Teams（每席位） | $20 | $85（比 Go 高 $5） | 4.25× |

同样花 $40：买 1 个 Plus 拿到 $160 额度，买 4 个 Go 拿到 $320——**杠杆差一倍**。

代价是 N 个小额度是**平行**的，不能像一个大额度那样当成一个池子：每个号有自己独立的 5 小时 / 每周 / 每月三层窗口，切换只能发生在请求边界。对持续产出的任务这几乎无感；对需要瞬时打满一个窗口的突发，N 个号反而更强（N × 单号的 5 小时额度）。

于是这个插件存在的理由就是：**让"N 个便宜号"用起来不费人**——自动挑剩余最多的、自动切、撞满了有兜底、过期了能识别。

> 上表的价格与倍数来自[官方 Go 文档](https://opencode.ai/zh/docs/console/go/)与实测的模型月限额（每个模型的限额在控制台 Go 页面按模型列出，会随模型变化）。多号是否合规见文末免责声明。

## 特性

- **只在自己管辖的流量上生效**：只有 provider / model 命中配置的会话才介入，其他会话一行都不碰。
- **provider 名不变**：轮转只改写 `activeCredentialRef` 的值，`opencode-go` 这个名字保持不动——保住上游 SDK 对这一家的特殊处理（比如 `reasoning_content` 的映射）。
- **分段轮转 + 再平衡**：不是"榨干再换"，而是按剩余额度平滑摊（算法规格见下）。
- **到期与耗尽分开**：额度满标记 `已封锁`，订阅没了标记 `已过期`，前者按重置时间探活，后者按更长的退避探活并在续费后自愈。
- **官方兜底**：全池不可用时切到按量付费的官方通道，可设每日上限；恢复后自动回池。
- **接管游离会话**：程序化入口（MCP / CLI / 预设）常把模型钉死在官方 provider 上，插件可把这些请求改走订阅（同一个模型，只换计费通道）。
- **手动锁定**：面板点「设为当前」就钉住，再平衡不会把你改回去；只有这个号真跑不动时才会换走。
- **全量事件留痕**：切换、封锁、过期都记事件，且**永不记录密钥**。

---

## 安装

插件本身是一个标准 DSH bundle（`dsh.bundle.patch` + `dsh.client`）。三步：

运行环境要求 Node.js 20.3 或更高版本，以及 DSH `0.1.0-rc.6` 或更高版本。

1. **准备凭据**（每号一把，互不覆盖）

   在 DSH 凭据里准备：
   - `OPENCODE_GO_KEY_A`、`OPENCODE_GO_KEY_B` …… 每个订阅一把
   - `OPENCODE_GO_API_KEY` —— **只作为轮转槽**，它的值由插件改写

   > 约束：账号自己的 ref 绝不能等于轮转槽的 ref。否则轮转会把唯一副本覆盖掉。
   > 账号 ID 与凭据 ref 也必须唯一。违反时插件会在面板顶部报「配置问题」，并阻止凭据槽写入。

2. **装进 profile**

   在 `~/.dsh/profiles/<profile>/package.json` 里加依赖，并把它列进 `dsh.profile.bundles`：

   ```json
   {
     "dependencies": { "dsh-go-pool-fallback": "link:path/to/dsh-go-pool-fallback" },
     "dsh": { "profile": { "bundles": ["...", "dsh-go-pool-fallback"] } }
   }
   ```

   如果之前手动禁过它，还需要在 profile 的 `cordis.patch.yml` 里放行：

   ```yaml
   - id: dsh-go-pool-fallback
     disabled: false
   ```

3. **显式启用轮转，再重启 DSH**

   随包配置的 `keyPool.enabled` 默认是 `false`：只采集并展示用量，不写凭据、不改路由（官方兜底也不会触发）。准备好独立账号凭据、确认上游适配器读取的确实是轮转槽后，在 profile 的配置覆盖中开启：

   ```yaml
   - id: dsh-go-pool-fallback
     config:
       keyPool:
         enabled: true
         activeCredentialRef: OPENCODE_GO_API_KEY
       accounts:
         - id: a
           credentialRef: OPENCODE_GO_KEY_A
         - id: b
           credentialRef: OPENCODE_GO_KEY_B
   ```

   也可先在设置页添加账号，再开启轮转。客户端半区的改动需要重启才能生效。

---

## 配置

配置写在 bundle patch 里（`cordis.patch.yml`），下面列出代码默认值。随包配置预填了轮转槽和官方通道名，但仍默认关闭轮转：

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件开关；关闭后停用自动写入轮转槽与后台轮转 |
| `dryRun` | `false` | 观察模式：算出该切谁，但不自动写凭据或改道 |
| `provider` / `model` | `opencode-go` / `deepseek-v4.1-flash` | **池通道**，只有落在这对上的会话才纳入轮转 |
| `keyPool.enabled` | `false` | **轮转总闸**。关着时只采集并展示用量，不写凭据、不改路由（**官方兜底也不会触发**） |
| `keyPool.activeCredentialRef` | `''` | 轮转槽的凭据名，上游适配器真正读取的那一个 |
| `accounts[]` | `[]` | `{ id, credentialRef }`，也可在界面里加 |
| `official.provider` / `.model` | `''` / `''` | 兜底通道（按量付费） |
| `adoptOfficial.enabled` | `true` | 是否接管白名单通道上的游离会话；provider 和 model 必须同时命中 |
| `adoptOfficial.providers` | `["deepseek-account","deepseek-official"]` | 要接管的 provider 名单 |
| `adoptOfficial.models` | `["deepseek-flash"]` | 要接管的 model 名单；其他模型保持原样 |
| `usageRefreshMinMs` | `60000` | 用量缓存时长 |
| `usageWarnPercent` | `85` | 达到这个百分比后改用下面更短的刷新间隔 |
| `usageWarnRefreshMs` | `15000` | 高水位时的刷新间隔 |
| `usageWaitMs` | `3000` | 请求路径上等用量的上限，超时就按已有数据决策 |
| `rotateSegmentPercent` | `50` | 分段阈值：本段消耗多少"余量百分点"后重选 |
| `rebalanceMarginPercent` | `20` | 别的号领先多少点就直接换，不等段走完；设 100 = 关掉 |
| `strategy` | `segment` | 换号策略：`segment` / `sequential` / `max` / `resetFirst`，见「换号策略可以换」 |
| `resetAdvanceHours` | `12` | `resetFirst` 专用：对方重置时间要早这么多小时才值得切过去（防抖） |
| `probeInitialMs` / `probeMaxMs` | `300000` / `1800000` | 额度耗尽后的探活退避 |
| `expiredProbeMs` / `expiredProbeMaxMs` | `1800000` / `21600000` | 订阅到期后的探活退避（更慢，续费后自动恢复） |
| `probeMinDelayMs` | `5000` | 探活最小延迟 |
| `maxOfficialCallsPerDay` | `0` | 插件管理的官方通道每日调用上限，按 UTC 日计数，`0` = 不限；达到上限会明确拒绝请求 |

### 默认配置文件长什么样

```yaml
- insert:
    - id: dsh-go-pool-fallback
      name: dsh-go-pool-fallback
      config:
        enabled: true
        provider: opencode-go
        model: deepseek-v4.1-flash
        keyPool:
          enabled: false
          activeCredentialRef: OPENCODE_GO_API_KEY
        official:
          provider: deepseek-official
          model: deepseek-flash
        adoptOfficial:
          enabled: true
          providers: [deepseek-account, deepseek-official]
          models: [deepseek-flash]
        rotateSegmentPercent: 50
        rebalanceMarginPercent: 20
```

---

## 工作原理

### 选号、改写槽位与请求绑定

```
请求 → agent/request 瀑布
        ├─ provider/model 不在管辖范围？原样放行
        ├─ 池通道：选号 → 需要就改写 key 槽 → 用原 provider/model 继续
        └─ 官方通道：池里还有可用号 → 改写成池通道；没有 → 检查日上限后使用官方
请求 → llm/stream 瀑布
        └─ 持有共享槽锁 → 同步并绑定本次账号 → 原样传递响应 → 完成或取消后释放锁
```

改写槽位用 `ctx.credentials.set(ref, value)`；上游每次请求都会重新解析这个 ref，所以下一次请求就生效。池通道的 `llm/stream` 从同步槽位到响应完成或取消全程持有共享槽锁，插件的其他槽位写入也使用同一把锁。错误关联本次实际使用的账号与仅在内存中的凭据快照，不读取另一个会话刚切换后的全局活动账号。整个过程不需要重启或重载 provider。

这会让同一池中的多个会话排队：一个流结束或取消后，下一个才能开始。其他 provider 不受该锁影响。锁覆盖完整的流，因为链中的其他中间件可能先产生响应块，首个块不能证明适配器已经读取凭据；本版本优先保证共享槽的一致性。

官方日上限覆盖配置中精确的 `official.provider/model`，以及同时命中 `adoptOfficial.providers/models` 的通道。其他 provider/model 不纳入本插件计数。若要限制自动兜底产生的付费调用，可将 `maxOfficialCallsPerDay` 设为正数；达到上限会返回明确错误，不会继续付费放行。调用次数不是金额，也不包含供应商自身的额外用量计费。

### 选号：分段轮转

```
分数 score(a) = min(100 - weekly.percent, 100 - monthly.percent)   # 周和月谁先撞谁说话
段基准        = 进入本段时的分数
段阈值 seg    = min(rotateSegmentPercent, 段基准)
本段消耗      = 段基准 - 当前分数（负增量按 0）

触发（按优先级）：
1. rebalance  别的号分数领先 > rebalanceMarginPercent  → 立刻换
2. segment    本段消耗 ≥ seg                          → 按分数重选，±1 点算平局、平局保留当前
3. blocked    当前号不可用                            → 从剩余可用号里挑最优
```

为什么不用"严格优先级榨干再换"：那样当前号会在 100% 那一刻丢请求，正是插件要避免的。
为什么两套阈值：`rebalance` 兜住突发（别贴着墙走），`segment` 兜住平稳消耗（多个号均匀摊）。

### 换号策略可以换

判断逻辑只有 `index.js` 里 `STRATEGIES` 那四个函数，每个十几行。配置里 `strategy` 选一个：

| `strategy` | 行为 | 适合 |
|---|---|---|
| `segment`（默认） | 分数 + 段阈值 + 再平衡 | 不想贴着 100% 走 |
| `sequential` | 当前号还能用就一直用，撞满才换 | 想留 N-1 个满血号当储备 |
| `max` | 永远用余量最多的，无迟滞 | 切得勤、要单号最大余量 |
| `resetFirst` | 优先用「月度额度最早重置」的号 | 各号重置日错开，想把快过期的先花掉 |

前三个的差别是**迟滞**：`max` 没有（谁多就换谁），`sequential` 无限大（不撞墙不动），
`segment` 在中间——领先超过 20 分才换、否则等段走完。频率与安全边际就是在这一格上调的。

`resetFirst` 是另一种思路：不看余量多少，看**谁下个月先回血**。先把快到期的那份额度花掉，
它重置时才不会浪费；代价是可能切到一个余量更少的号，所以它和 `segment` 一般不混用
（要混就把 `resetAdvanceHours` 调大，只在两者的重置日差得很远时才动）。

想写自己的，只要实现一个纯函数：

```js
// 放进 STRATEGIES 即可；rotationTarget 负责基准、锁定、重置、落库
myStrategy({ cfg, usable, current, score, seg, consumed }) {
  return { account: /* usable 里的某一个 */, reason: 'my_reason' }
}
```

`score(a)` 给的是 `min(周剩余, 月剩余)`，取不到用量时返回 50。`reason` 会直接写进事件日志。

### 与同类项目的区别

这个领域已经有人做了，而且做得比这里完整得多（比如 `dsh-opencode-routing`、
`dsh-opencode-go-pool`）。这个项目**不是它们的替代品**，它解决的是另一个需求：**想读完、想改。**

| | 本项目 | 成熟同类 |
|---|---|---|
| 组织 | 一个 host 入口 + 一个设置页入口 | 多模块、多语言、状态页对接 |
| 选号策略 | 四个十几行的纯函数，配置切换 | 通常是顺序轮转 |
| 切号时机 | `agent/request` 路由，`llm/stream` 绑定凭据；失败不重试 | 有的能在同一步重试 |
| 到期处理 | 401/403 → 标记过期 → 慢探针 → 续费自愈 | 多数只做额度耗尽 |
| 手动介入 | 面板「设为当前」即锁定，不被自动改回 | 一般只有「立即切换」 |
| 测试 | 离线策略用例与缺陷回归测试 | 依具体项目而定 |

选这个的理由通常是：你想知道它什么时候会切号、为什么切，并且随时能换一套自己的策略；
而不是把它当成一个不透明的路由器。

### 失败与恢复

| 情况 | 判定 | 处理 |
|---|---|---|
| 402 / `QUOTA_EXCEEDED` + 用量确认 100% | 额度耗尽 | 标记封锁，按最近的重置时间探活 |
| 401 / 403 / `AUTH` | 无有效凭据或无 Go 使用权 | 标记 `expired`，换用可用账号，按更慢的退避持续探活 |
| 用量接口明确返回失效状态 | 订阅失效的兼容信号 | 同上；未知状态不会一概判为到期 |
| 用量接口 `status=rate-limited` 且用量为 100% | 额度耗尽 | 按用量封锁处理，不标记订阅到期 |
| 探活拿到正常用量 | 已恢复 | 自动解封，不需要手动点 |

> 401 发生的那一轮会失败：插件不重试。上游驱动是先落 chunk 再判失败的，重试会重复输出。
> 从下一轮开始自动用新号，不需要人工干预。

面板、请求预检、后台刷新和探针共用用量状态处理。连续鉴权失败仍会更新退避并排下次探针；重新拿到正常额度后可以解封。`expired` 是插件对账号不可用的分类，不表示插件已经核实具体的账单或订阅终止原因。

---

## 面板

设置 →「Go 订阅额度」：

- 每个号一张卡：5h / 本周 / 本月 三条进度条 + 重置倒计时
- `已过期` / `已封锁` 徽章区分两种不可用
- 轮转分段进度条：本段已消耗 / 阈值，以及当前判定原因（保持 / 再平衡 / 段满重选 / 手动锁定）
- 计数：换 key 次数（自动 / 手动）、重选次数、官方调用次数
- 操作：设为当前、删除（带内联二次确认；仅从池移除，凭据服务中的 key 仍保留）、添加（key 直接写进 DSH 凭据服务）

面板每 30 秒自动刷新；页面不可见时跳过。请求和后台预检使用用量缓存，共享同一账号正在进行的刷新。暂停会停止后台轮转与探针；恢复会重新启动后台刷新和仍需运行的探针。

---

## 数据与安全

- 插件只存 `id / credentialRef 名 / 百分比 / 时间戳 / 事件`，**state.json 里没有任何密钥**。
- 密钥只经由 DSH 的凭据服务读写，事件与日志都不包含密钥内容。
- HTTP 路由挂在 `/dsh-go-pool-fallback/api/v2/*`，走 DSH 自己的信任栅栏（回环 / 监听地址 / `--trusted-host` + 浏览器会话认证），和同机其它界面同一套放行规则。
- 写入前会校验账号 ID、凭据 ref 与轮转槽冲突；冲突会显示在面板顶部，并阻止改写槽位。界面添加账号时也会拒绝大小写别名造成的凭据覆盖。
- 自动槽位同步在禁用、暂停、观察模式或实例已销毁时停止。界面明确提交的新账号密钥属于凭据录入操作，应与自动轮转区分。

---

## 事件类型

`~/.dsh/dsh-go-pool-fallback/state.json` 的 `events` 数组（最近 200 条）：

| 事件 | 含义 |
|---|---|
| `key_swap` | 改写轮转槽（`to` / `origin`） |
| `reselect` | 按分段/再平衡重选（`from` / `to` / `reason` / `seg` / `consumed`） |
| `block` / `unblock` | 额度耗尽 / 恢复 |
| `expire` / `unexpire` | 订阅到期 / 续费恢复（`by` 标明是 HTTP 码还是 `status`） |
| `to_official` / `to_pool` | 切到官方 / 回到池 |
| `adopt` | 接管了一个钉在官方 provider 上的会话 |
| `to_next` | 当前号失效后自动换到下一个 |

排查时先看这张表，比看界面快。

---

## 测试

```bash
npm test
```

测试使用假 ctx、假 `fetch` 和临时 `HOME`，不联网、不碰真实凭据。策略测试覆盖分段、再平衡、平局、重置、封锁切换、手动锁定和接管；缺陷回归覆盖连续鉴权失败后的探活、面板封锁与恢复、凭据写入保护、真实宿主错误形状、并发错误归属、官方日上限、槽位漂移、账号冲突及暂停恢复。

离线测试不替代真实 DSH 集成验证；本版本没有通过这些测试证明线上服务或完整热重载流程均正常。

如已安装 DSH，可将 `DSH_TEST_NODE_MODULES` 指向其 `node_modules` 目录后运行 `npm run test:integration`。该测试使用真实 Cordis、LLM runtime 与 BlockAssembler，以及假凭据和假适配器，验证事件连接、错误归属与插件重启，全程不联网。

官方日上限按 `agent/request` 批准的请求轮次计数：取消或上游失败仍占用一次；SDK 内部重试不逐次计数。它不是金额预算，也不限制绕过该事件直接调用适配器的流量。

---

## 已知限制

- **用量接口是 OpenCode Go 专有的**（`https://opencode.ai/zen/go/v1/usage`）。换供应商需要改 `USAGE_URL` 与字段解析。
- 依赖 DSH `agent/request`、`agent/request-error`、`llm/stream`、`ctx.credentials`、`ctx.webServer` 接口。
- 同一池的流全程串行，长响应会使其他池会话等待；其他插件直接写相同槽位不受本插件的锁保护。
- 不支持在同一个流的下游中嵌套调用同池或改写其轮转槽；检测到重入时明确拒绝，避免互相等待。
- 同一进程内，同一 DSH HOME 的实例在热重载时共享运行状态。销毁旧实例会取消其排队写入，并持久化已完成的变更；完整热重载流程尚未实机验证。
- 同一 DSH HOME、状态目录和轮转槽应由单个宿主进程管理。原子替换用于避免半写状态文件，不提供跨进程锁、状态合并或多进程并发保证。
- 多个订阅号合用算不算违反服务条款，取决于供应商条款与你的实际用法，请自行判断。

---

## 免责声明

- 本项目与 OpenCode、DeepSeek 均无关联，不代表任何官方立场。
- 多个订阅账号合并使用是否违反你所在地区的法律与服务条款，由**使用者自行判断并承担后果**。
- 本仓库不含任何密钥、账号或厂商素材；商标与接口归属各自所有者。
- 使用本插件可能导致账号被限制或停用，作者不承担由此产生的损失。

## 许可

[MIT](LICENSE)
