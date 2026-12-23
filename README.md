# dsh-go-pool-fallback

![Node >=20.3.0](https://img.shields.io/badge/node-%3E%3D20.3.0-339933?style=flat-square)
![DSH >=0.1.0-rc.6](https://img.shields.io/badge/DSH-%3E%3D0.1.0--rc.6-4c6ef5?style=flat-square)
![License MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

把多个 OpenCode Go 订阅合并成一个配额池的 DSH 插件：自动轮转账号、耗尽切官方 API、恢复后自动回池，并在设置页提供实时额度面板。

> Single-file host (`index.js`) + single-file settings panel (`client.js`). Readable enough to audit in one sitting, easy to swap your own rotation strategy.

---

## 核心功能

- **只改凭据槽位，不动 provider 名**：轮转时只重写 `activeCredentialRef` 的值，`opencode-go` 保持不变，避免丢失上游 SDK 对该 provider 的特性处理（如 `reasoning_content` 映射）。
- **四套可插拔策略**：默认分段轮转 + 再平衡（`segment`），也支持顺序榨干（`sequential`）、永远用余量最多（`max`）和先重置先花（`resetFirst`）。
- **耗尽与到期分开处理**：`402` / `QUOTA_EXCEEDED`（需用量确认 100%）记为「已封锁」并按重置时间探活；`401` / `403` / `AUTH` 记为「已过期」，按更长退避探活，续费后自动恢复。
- **官方兜底与游离会话接管**：全池不可用时切到官方按量通道（支持 UTC 每日调用上限）；可选接管钉在官方 provider 上的同模型会话（如 CLI / MCP / 预设入口）。
- **手动锁定**：面板点击「设为当前」即固定使用该账号，直到它不可用才会自动换走。
- **共享槽锁与精确错误归属**：池通道的 `llm/stream` 全程持有槽锁并绑定实际使用的账号与内存凭据快照，并发场景下不会误封别的号。
- **零密钥落盘**：`state.json` 和事件日志只存账号 ID、凭据 ref 名、百分比与时间戳，不写入任何 API Key。

<details>
<summary>为什么用多个 $10 Go 而不是单个 $40 Go Plus？</summary>

按[官方 Go 文档](https://opencode.ai/zh/docs/console/go/)与控制台展示的 DeepSeek V4.1 Flash 月限额：

| 套餐 | 月费 | 月限额 | 杠杆 |
| --- | --- | --- | --- |
| Go | $10 | $80 | **8.0×** |
| Go Plus | $40 | $160 | 4.0× |
| Go Teams（每席位） | $20 | $85 | 4.25× |

同样 $40，4 个 Go 的总额度是 1 个 Plus 的两倍，代价是每个号各自有独立的 5h / 周 / 月窗口。这个插件就是为了省掉手动换 key 的麻烦。（多号是否合规见文末说明。）

</details>

---

## 工作流程

```mermaid
flowchart LR
    R[请求进入] --> C{命中池通道或<br/>接管白名单?}
    C -- 否 --> P[原样放行]
    C -- 是 --> Pool{池内有可用账号?}
    Pool -- 是 --> Swap[同步 activeCredentialRef] --> Stream[llm/stream 持槽锁执行]
    Pool -- 否 --> Cap{达到官方<br/>日上限?}
    Cap -- 否 --> Off[切到官方通道]
    Cap -- 是 --> Err[明确拒绝本次请求]
```

> 同一个池的 `llm/stream` 会串行排队（长响应会让其他池会话等待），其他 provider 不受影响；同一流内嵌套调用同池会直接拒绝，避免死锁。插件不自动重试失败的请求，避免流式输出重复。

---

## 快速开始

环境要求：**Node.js >= 20.3.0**、**DSH >= 0.1.0-rc.6**。

### 1. 准备独立凭据

在 DSH 凭据服务中准备：

- 每个订阅各自独立的 ref，例如 `OPENCODE_GO_KEY_A`、`OPENCODE_GO_KEY_B`
- 轮转槽 ref：`OPENCODE_GO_API_KEY`（值由插件改写，上游适配器真正读取的那一个）

> **注意**：账号自身的 `credentialRef` 绝不能等于 `activeCredentialRef`（忽略大小写亦不可冲突），否则轮转会覆盖唯一副本。配置冲突会在面板顶部报错并阻止写槽。

### 2. 安装到 profile

在 `~/.dsh/profiles/<profile>/package.json` 中添加依赖并加入 bundles：

```json
{
  "dependencies": {
    "dsh-go-pool-fallback": "link:path/to/dsh-go-pool-fallback"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-go-pool-fallback"]
    }
  }
}
```

若之前手动禁用过，在 profile 的 `cordis.patch.yml` 里设 `disabled: false`。

### 3. 开启轮转并重启 DSH

随包默认配置中 `keyPool.enabled` 为 `false`（**仅采集并展示用量，不改写凭据、不切换路由、不触发官方兜底**）。确认独立凭据和轮转槽后，在 profile 的配置覆盖中显式开启：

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

也可以先在 **设置 → Go 订阅额度** 里添加账号，再打开 `keyPool.enabled`。前端面板改动需要重启 DSH 生效。

---

## 换号策略

分数定义为 `min(100 - weekly.percent, 100 - monthly.percent)`（无用量数据时按 `50` 算）。通过 `config.strategy` 切换：

| 策略 | 行为 | 适合场景 |
| --- | --- | --- |
| `segment`（默认） | 每消耗 `rotateSegmentPercent` 重选一次；别号领先超过 `rebalanceMarginPercent` 立刻切 | 平衡各号消耗，避免贴着 100% 撞墙 |
| `sequential` | 当前号能用就一直用，耗尽或失效才换 | 想把其余号留作完整储备 |
| `max` | 总是选余量最高的号 | 追求单号最大余量，不介意频繁切换 |
| `resetFirst` | 优先使用月度额度最早重置的号（需领先 `resetAdvanceHours`） | 各号重置日错开，先把快过期的花掉 |

想加自己的策略，在 [index.js](index.js) 的 `STRATEGIES` 里添一个纯函数即可：

```js
myStrategy({ cfg, usable, current, score, seg, consumed }) {
  return { account: /* usable 中的某一项 */, reason: 'my_reason' }
}
```

---

## 配置参考

以下为代码默认值。随包 [cordis.patch.yml](cordis.patch.yml) 预填了 `activeCredentialRef: OPENCODE_GO_API_KEY` 和 `official: { provider: deepseek-official, model: deepseek-flash }`，但仍默认保持 `keyPool.enabled: false`。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件开关；关闭后停用自动写入与后台轮转 |
| `dryRun` | `false` | 观察模式：只计算目标账号，不写凭据、不改路由 |
| `provider` / `model` | `opencode-go` / `deepseek-v4.1-flash` | 池通道；仅匹配的请求纳入轮转 |
| `keyPool.enabled` | `false` | **轮转总闸**；关闭时仅采集展示，不写凭据、不改路由、不触发兜底 |
| `keyPool.activeCredentialRef` | `''` | 轮转槽凭据名 |
| `accounts[]` | `[]` | `{ id, credentialRef }`；也可在设置页添加 |
| `official.provider` / `.model` | `''` / `''` | 全池不可用时的兜底通道 |
| `adoptOfficial.enabled` | `true` | 接管同时命中下方白名单的官方通道请求 |
| `adoptOfficial.providers` | `["deepseek-account", "deepseek-official"]` | 接管 provider 白名单 |
| `adoptOfficial.models` | `["deepseek-flash"]` | 接管 model 白名单 |
| `strategy` | `segment` | `segment` / `sequential` / `max` / `resetFirst` |
| `rotateSegmentPercent` | `50` | 分段阈值（百分点） |
| `rebalanceMarginPercent` | `20` | 再平衡领先阈值；设为 `100` 等同关闭 |
| `resetAdvanceHours` | `12` | `resetFirst` 最小领先小时数（防抖） |
| `usageRefreshMinMs` | `60000` | 用量缓存时长 |
| `usageWarnPercent` | `85` | 高水位百分比 |
| `usageWarnRefreshMs` | `15000` | 高水位刷新间隔 |
| `usageWaitMs` | `3000` | 请求路径等待用量的超时上限 |
| `probeInitialMs` / `probeMaxMs` | `300000` / `1800000` | 额度耗尽后的探活退避 |
| `expiredProbeMs` / `expiredProbeMaxMs` | `1800000` / `21600000` | 订阅到期后的探活退避 |
| `probeMinDelayMs` | `5000` | 探活最小延迟 |
| `maxOfficialCallsPerDay` | `0` | 兜底及接管白名单通道的每日调用上限（UTC 日，`0` = 不限；按 `agent/request` 轮次计数，非金额） |

---

## 设置页与排障

入口：**设置 → Go 订阅额度**（每 30 秒自动刷新，页面隐藏时跳过）：

- 顶部显示版本号、当前运行模式（关闭 `keyPool.enabled` 时会明确提示「仅采集模式」）、配置冲突与写盘错误。
- 每张账号卡展示 5h / 本周 / 本月进度条与重置倒计时，徽章区分「已过期」与「已封锁」。
- 支持「设为当前」、添加账号（名称支持字母、数字、`_` 和 `-`，最长 32 位）以及带内联二次确认的移除操作。**移除仅从池中剔除，不会删除 DSH 凭据服务中的 key**；若删掉的是当前活动账号，会自动重同步到剩余账号或清空对应的槽位值。
- HTTP 接口挂在 `/dsh-go-pool-fallback/api/v2/{state,action}`，复用 DSH 的 `connection.requestRejection` 信任栅栏。

<details>
<summary>状态文件与事件类型（<code>~/.dsh/dsh-go-pool-fallback/state.json</code>）</summary>

`events` 数组保留最近 200 条记录，不含任何密钥：

| 事件 | 含义 |
| --- | --- |
| `key_swap` | 改写轮转槽（`to` / `origin`） |
| `reselect` | 按分段或再平衡重选（`from` / `to` / `reason` / `seg` / `consumed`） |
| `block` / `unblock` | 额度耗尽 / 恢复（含手动解除） |
| `expire` / `unexpire` | 鉴权或状态判定过期 / 续费恢复 |
| `to_official` / `to_pool` | 切往官方兜底 / 回到订阅池 |
| `adopt` / `adopt_failed` | 接管游离官方会话成功 / 写入槽位失败回落官方 |
| `to_next` | 当前账号失效后自动切至下一个 |

</details>

---

## 测试

```bash
npm test
```

全部离线运行（假 `ctx`、假 `fetch`、临时 `HOME`），不联网、不碰真实凭据，覆盖策略切换、再平衡、锁定、到期退避与恢复、槽锁序列化、错误归属、官方日上限、原型链防护、定时器溢出钳制、配置冲突与热重载边界。

若本机已安装 DSH，可额外跑真实 Cordis + `LlmRuntime` + `BlockAssembler` 集成测试（仍为离线假适配器）：

```powershell
$env:DSH_TEST_NODE_MODULES = "$env:USERPROFILE\.dsh\profiles\node_modules"
npm run test:integration
```

---

## 已知限制与免责声明

- 用量查询依赖 OpenCode Go 专有接口（`https://opencode.ai/zen/go/v1/usage`）；运行期依赖 DSH `agent/request`、`agent/request-error`、`llm/stream`、`ctx.credentials` 与 `ctx.webServer`。
- 同一 `HOME`、状态目录与轮转槽应由单个宿主进程管理，不提供跨进程锁；其他插件直接写同一槽位不受本插件锁保护。
- 完整 DSH 热重载流程尚未经长期线上实机验证。
- `expired` 是插件对鉴权失败或明确失效状态的分类，不代表已核实具体账单原因。
- 本项目与 OpenCode、DeepSeek 无关联；多号合用是否符合服务条款及当地法规请自行判断并承担风险。

## License

[MIT](LICENSE)
