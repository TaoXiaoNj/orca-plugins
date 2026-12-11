# API 用量分析

Orca 右侧栏面板：按 **workspace（worktree / folder）** 聚合本机经 magpie 网关发出的
大模型调用，展示 TTFT、输出速率、单次耗时和限流归因。界面为窄侧边栏（360–420px），
跟随 Orca 深浅色主题。

![概览视图](docs/shots/overview-400.png)

<img src="docs/shots/workspaces-400.png" alt="工作区卡片" width="400" />

## 指标

时间窗：默认 30 分钟；可选 30 分钟、1 / 2 / 5 小时、24 小时、2 天或自定义日期。
面板分「概览」「工作区」两个 Tab：概览放限流/错误和 KPI，工作区按优先级列卡片。

- 调用数、成功率（`status === 200`）
- TTFT：`ttft_ms` 的 p50 / p90；缺失值跳过，不按 0 计
- 首个可见文本：`first_text_ms` 的 p50
- 单次耗时：`ms` 的 p50 / p90
- 输出速率：`out / ((ms - (first_reasoning_ms ?? ttft_ms)) / 1000)`，仅取成功且分母 > 0
- 输出 token 总量
- 每个 workspace 卡片的**全时段累计 token**：`in + out` 合计，并分列入 / 出 / 缓存命中
  （`cache_read`）；按 session 归属汇总，该 worktree 下主 agent 与它启动的子 agent 全部计入。
  累计值不受时间窗影响，旁边标注参与的 agent 个数
- 限流分类（`status` + `err` + `err_type`，大小写无关）：
  - 配额类：402、`FreeUsageLimitError`、`free usage limit reached`、`insufficient account funds`、
    `subscription` + `ended|required`、`quota`、`insufficient`
  - 上游过载：429 且含 `overloaded` / `at capacity` / `prefill_cap_refused` / `rate limit` /
    `too many requests`
  - 其它 429 单独计数
- 被吸收的限流：`routing/*.jsonl(.gz)` 的 `tries[]` 里非最后一次尝试的 429/402 次数
- 每个 workspace 卡片有窗口内 sparkline（48 个桶，字符柱按高度堆叠、底边对齐，窄栏不溢出）
- 概览里的「模型性能」按调用量取上游 provider/model Top 5，并按指标分成三组
  （TTFT / 输出速率 / 耗时 p50）：组内按表现从优到差排序，字符条长度按组内最大值归一，
  绿=组内最优、黄=中间、红=最慢，并标出名次、第 1 名 🏆、最后一名 🐢，同时标出相对最优的
  百分比差；有配额 / 过载的模型显示徽标
- 「限流与错误」的每条事件可展开查看完整错误文本（超长 URL 用零宽空格换行）

## 数据源与归属链

只读以下文件，不修改 magpie 配置：

- `~/.config/magpie/usage.jsonl`：逐次调用（`t` / `agent` / `session` / `in` / `out` /
  `cache_read` / `ms` / `ttft_ms` / `status` …）
- `~/.config/magpie/routing/YYYY-MM-DD.jsonl(.gz)`：路由快照、`tries[]`、`folder`

session → 分组的映射优先级：

1. **routing `folder` 是分组键**：维护每个 session 最近一条带 `folder` 的记录（cwd 末两段）。
   与现存 workspace 路径做后缀匹配，命中一个就用 workspace 的名字/分支。
2. 命中多个 workspace 时不猜：单列一张「folder 原文 + 歧义」卡片。
3. `folder` 没有命中现存 workspace 时，不丢进「未归属」，而是用 folder 本身建一个
   **历史工作区**组。名字优先取 `~/.config/orca/orca-usage-worktree-history.json`
   中同后缀路径的显示名，没有显示名就用 folder 原文（如 `yuntong-web/basslet`）。
4. 没有 folder 时才回退 transcript 的 cwd：
   - codex：`~/.codex/sessions/**/rollout-*-<id>.jsonl` 首行 `payload.cwd`
   - opencode：`~/.local/share/opencode/opencode.db` 的 `session_v2(id, directory)` /
     `session(id, directory)`（Node `node:sqlite`，失败时用 `python3` 只读打开）
   - claude：`~/.claude/projects/<slug>/<session>.jsonl` 首条带 `cwd` 的记录
5. 既没有 folder、也没有 cwd 的调用才归入「未归属」，不丢弃。

归属使用**最长路径前缀**匹配，worktree 优先于其父目录。覆盖率按「除未归属外的调用数 /
总调用数」计算，历史工作区组与歧义组都计为已覆盖。
归属按 session 最近一条 folder 取整段会话，因此 absorbed 也随该 session 的最终 folder
归组，不按每次尝试发生时的目录拆分。
Orca 对声明式布局有 400 个节点的上限，因此卡片最多展示前 10 组：现存 workspace 永远排在
历史工作区之前，两组内部再按「过载 → 配额 → 调用量」排序；历史组前有「已关闭的历史工作区」
分隔，其余分组以汇总行给出数量与调用量。

## 增量与存储

- `usage.jsonl` 按字节 offset 增量读取；写入中途的半行留到下次。
- routing 的历史 `.gz` 只解析一次，当天 `.jsonl` 按 offset 追加。
- 解析出的调用压成定长数组，按 1500 条一块 **gzip + base64** 存入 `orca.storage`，
  另有一个小 manifest 保存 cursor、session 映射与分块数量。manifest 最后写入：
  中途崩溃时旧 cursor 仍有效，下次重读同一段而不会丢调用。
- 记录格式带版本号（当前 v6，存 `in` / `cache_read`）。版本升级后首次刷新会整体重读一次
  `usage.jsonl` 补齐历史累计值，之后照旧按 offset 增量。
- 聚合结果按 `window + 数据版本 + workspace 版本` 缓存；面板打开拉一次，刷新按钮强制
  追加解析，另有 60s 定时刷新（卸载时清理）。

## 文件

- `src/panel.tsx`：components 面板（中文、窄栏、Tabs、卡片、sparkline）
- `src/worker.ts`：`trusted-worker` 入口，注册 `stats.get`
- `src/aggregate.ts`：纯函数：限流分类、分位、folder/路径匹配、窗口汇总
- `src/sources.ts`：只读日志、routing、codex/opencode/claude 索引
- `src/state.ts`：增量 cursor、session 映射缓存、分块持久化
- `src/protocol.ts`：面板与 worker 的类型契约
- `src/*.test.ts(x)`：聚合、增量、worker、面板测试
- `src/panel.check.ts`：空数据 / 有数据两个 check 场景

## 开发与验收

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --json
orca plugin dev request . stats.get --data '{"window":"7d"}' --json
orca plugin shot local.api-usage-panel --panel api-usage-panel --width 400 \
  --out docs/shots/overview-400.png --json
```

插件申请的能力只有 `storage:own`（增量缓存）与 `workspace:read`（workspace 路径/分支）。

## 安装

在 Orca 里从仓库安装：

```sh
orca plugin install https://github.com/TaoXiaoNj/orca-plugins/tree/main/plugins/api-usage-panel
```

或从插件市场搜索「API 用量分析」。插件只读本机 `~/.config/magpie` 下的日志与 sqlite
（只读 URI），不联网、不上传任何数据。

## 许可

MIT
