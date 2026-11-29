# DSX 删除流程深度重构 — 设计文档

日期：2026-11-29
状态：待批准

## 一、意图与为什么（Intent & Why）

DSX 的核心价值是「用链接管理 DeepSeek 会话」，但当前两个入口（油猴面板、CLI）各自实现了一套删除编排，已经出现行为漂移，且油猴端操作路径偏重：

1. **油猴端痛点**（用户原话）：浏览器脚本应该「点击删除就是删除当前会话，不做多余的事情，删除成功之后刷新页面」。当前流程是：默认预演 → 解析预览 → 确认框（>5 条还要输 DELETE）→ 下载快照 → 点「已保存，继续删除」→ 删除 → 只重拉列表不刷新页面。对一个「删当前会话」的日常操作来说太重。
2. **代码结构**：`src/userscript/main.ts`（678 行）与 `src/cli/index.ts`（534 行）各写了一份「解析 → 归属校验 → 快照 → 删除前复核 → 执行 → 删后复核 → reconcile」的编排胶水，且两处细节已经不一致（见「现状」），违背了 `docs/architecture.md` 里「两端行为不会漂移」的承诺。

本次重构同时解决这两件事：**行为上让油猴端一键直达，结构上把删除语义收拢到 core 单一实现。**

## 二、目标 / 非目标 / 反目标

### 目标

- G1：油猴端「点执行删除 = 直接删当前会话 → 删完刷新页面」，默认不预演、默认不下载快照、无确认框。
- G2：把「链接判定 → 删除前复核 → 快照捕获 → 删后复核 + reconcile」抽成 core 单一实现，两端复用，消除行为漂移。
- G3：CLI 端删除前的「每项重列全量列表」改为「一次性重列 + 缓存」，与油猴对齐并消除重复的全量翻页开销。

### 非目标

- 不动 CLI 的默认安全姿态：CLI 仍默认 preflight、默认生成快照、批量 >5 仍需 `--yes`。
- 不做侧栏逐条删除图标（roadmap 下一优先级，本次不碰）。
- 不改删除接口、分页方言、快照格式、报告结构、断点续跑协议。
- 不新增依赖。

### 反目标（做成什么样就算失败）

- 点「执行删除」时还弹任何确认框（confirm/prompt）——那正是要消除的。
- 为了「共享」而塞进一个巨型的 `runEverything()` orchestrator，让两端代码比现在更难读。
- 破坏 `src/core` 的纯净性：core 不得 import DOM / Node 专属 API。
- 重构后 `pnpm typecheck` / `pnpm test` / `pnpm build` 任一不绿。

## 三、现状（重构前必须看清的事实）

### 3.1 两端共有的删除编排链

| 步骤 | 油猴 `main.ts` | CLI `index.ts` | 差异 |
|---|---|---|---|
| 解析链接 | `parseLinks(splitLines(...))` + `dedupeLinks` | 同 | 一致 |
| 归属校验 | `refresh()` 里 `guardLink` → Row[] | `main()` 里 `guardLink` → PlanItem[] | 判定逻辑一致，结构不同 |
| 快照捕获 | `getMessages` + `buildSnapshot` + `download` | `getMessages` + `buildSnapshot` + 写文件/加密/复用 | 落盘方式不同（环境差异，合理） |
| 删除前复核 | **一次性** `listSessions({stopWhenFound: ids})` 缓存 `gateIndex`，比对 `updatedAt` | **每项** `listSessions()` 全量重列，`guardLink` + `snapshotMatchesMeta` | **行为漂移**：重列粒度不同 |
| 执行 | `runQueue` | `runQueue` | 一致 |
| 删后复核 | `verifyDeleted` + `reconcileDeletedResults` | 同 | 一致 |

### 3.2 油猴端默认行为（当前 vs 目标）

| 项 | 当前 | 目标 |
|---|---|---|
| `dry`（仅预演）复选框 | 默认勾选 | 默认**不**勾选 |
| `noshot`（不下载快照）复选框 | 默认不勾（`dsx:skip-snapshot:v1 !== '1'`） | 默认勾选 |
| 删除前确认 | `confirm`（>5 条 `prompt` 输 DELETE） | 无 |
| 快照 SAVED 门 | `askSaved`（点「已保存，继续删除」） | 仅在「下载快照」开启时保留 |
| 删除成功后 | 重拉列表 + re-render | 重拉列表 + re-render **+ `location.reload()`** |

### 3.3 关键常量（重构不动）

- `HARD_BATCH_LIMIT = 50`（`src/core/batch.ts`）
- `CONFIRM_THRESHOLD = 5`（CLI，保留）
- `BASE_URL = 'https://chat.deepseek.com'`（CLI）
- `SKIP_SNAPSHOT_KEY = 'dsx:skip-snapshot:v1'`（油猴，语义反转，见 §4.3）

## 四、设计

### 4.1 方案（已在对话中选定）

- **1a**：保留现有油猴面板，改默认行为（采纳）。
- **2a**：加防误触二次确认（**否决**，用户原话「不允许防止误触，ds 官方页面已经有防止误触」）。
- **3a**：两端一起抽共享编排器（采纳）。

### 4.2 新增 `src/core/flow.ts`（共享编排，纯逻辑）

core 保持「无 DOM、无 Node API」，新模块通过参数注入环境差异（落盘、展示、交互）。导出四个函数：

```ts
// 1. 链接判定：统一「对每个 ParsedLink 用 index 判定」为单一结果类型。
//    CLI 的 PlanItem 与油猴的 Row 都从它派生，消除两处 guardLink 分支重复。
export interface ClassifiedLink {
  link: ParsedLink;      // 原始解析结果（报告脱敏用 sanitizeLinkForReport 在入口做）
  id?: string;
  title?: string;
  updatedAt?: number;
  pinned?: boolean;
  action: 'delete' | 'reject' | 'skip';
  code?: GuardCode | 'RESUME_DONE';
  detail?: string;
}
export function classifyLinks(
  links: ParsedLink[],
  index: Map<string, SessionMeta>,
  options: { protectPinned: boolean; doneIds?: ReadonlySet<string> },
): ClassifiedLink[]

// 2. 删除前复核：统一「一次性重列 + 缓存 + guardLink + updatedAt 比对」。
//    返回一次重列得到的会话列表（调用方自行 buildIndex），替代 CLI 每项重列与油猴手动缓存。
export async function buildDeleteGate(
  transport: Transport,
  ids: readonly string[],
  onPage?: (page: number, collected: number) => void,
): Promise<SessionMeta[]>

// 对单个目标做删除前校验：guard + updatedAt 精确匹配。不匹配即抛错（runQueue 捕获为
// PRE_DELETE_VALIDATION_FAILED 并中止，与现状一致）。
export function assertDeletable(
  id: string,
  gateIndex: Map<string, SessionMeta>,
  expectedUpdatedAt: number,
  options: { protectPinned: boolean },
): void

// 3. 快照捕获：统一「拉消息 + buildSnapshot + assertUsableBackups」。
export async function captureSnapshots(
  transport: Transport,
  metas: SessionMeta[],
): Promise<Snapshot[]>

// 4. 删后复核 + reconcile：统一 verifyDeleted + reconcileDeletedResults。
export async function verifyAndReconcile(
  transport: Transport,
  ids: string[],
  results: ExecResult[],
): Promise<{
  results: ExecResult[];
  verify?: Array<{ id: string; stillThere: boolean }>;
  verifyError?: string; // verifyDeleted 抛错时的原始错误，供调用方记审计日志；verify 缺失即复核失败
}>
```

**统一重列粒度（关键决策）**：CLI 当前每项 `beforeDelete` 全量 `listSessions()` 是遗留低效实现，油猴注释已实测「每项重列三次等待没有额外收益（14 页 × 100）」。统一为**一次性重列 + 缓存**，CLI 也改为一次性，`assertDeletable` 在每次 `beforeDelete` 里用缓存 index 做 guard + `updatedAt` 比对（`snapshot.updatedAt` 与 `expectedUpdatedAt` 等价，因为快照与预览来自同一次 meta）。

### 4.3 油猴端行为变更（`src/userscript/main.ts`）

1. **默认不预演**：`dryBox.checked = false`（初始值改为不勾）。
2. **默认不下载快照**：`skipBox.checked = true` 初始值；`SKIP_SNAPSHOT_KEY` 语义反转——用 `'dsx:skip-snapshot:v1'` 存「0 = 下载快照（用户主动关掉了跳过）」。持久化读取改为「默认 true，除非存的是 `0`」。
3. **去掉删除前确认**：删除 `applyBtn` 里的 `confirm` / `prompt` 分支，直接进入删除。
4. **删完刷新**：`verifyDeleted` 成功且 `stillThere === 0` 时，`location.reload()`；`stillThere > 0` 或复核失败时不刷新，保留提示（避免删不干净还刷新掩盖问题）。
5. **快照 SAVED 门保留但仅当开启快照时**：`askSaved` 门只在「下载快照」路径出现；默认路径（跳过快照）不出现任何门。

> 我的 call（请批准文档时确认）：第 3 条只针对油猴端。CLI 保留 `>5 --yes` 批量闸门——它是批量工具的体量保护，且 `docs/roadmap.md` 验收标准明确要求「批量 >5 无 --yes 拒绝执行」。若你希望 CLI 也去掉，请指出。

### 4.4 两端入口重写

- **`src/userscript/main.ts`**：`applyBtn` 流程改为「dry 短路 → 无 targets 时用当前页 → `classifyLinks` → `captureSnapshots`(若开启) → `buildDeleteGate` + `assertDeletable` → `runQueue` → `verifyAndReconcile` → 刷新」。`refresh()` 的 guard 判定改走 `classifyLinks`。
- **`src/cli/index.ts`**：`main()` 的 plan 构造改走 `classifyLinks`（`doneIds` 复用已有 `completedIds`），`beforeDelete` 改为一次性 `buildDeleteGate` + `assertDeletable`，快照捕获改走 `captureSnapshots`，删后复核改走 `verifyAndReconcile`。保留 CLI 独有的写文件/加密/复用/报告/progress/退出码逻辑。

### 4.5 测试策略

- 新增 `tests/flow.test.ts`：沿用既有模式（`executor.test.ts` 的 `makeTransport` 出栈注入、`repository.test.ts` 的 `transportFor`）测四个共享函数，重点覆盖：
  - `classifyLinks` 的三态（delete/reject/skip）与 `doneIds` 跳过；
  - `assertDeletable` 在 `updatedAt` 变化 / 置顶 / 不在列表时的抛错；
  - `buildDeleteGate` 的 `stopWhenFound` 早停（全命中）与缺任一条时全量翻页；
  - `verifyAndReconcile` 对 `verify === undefined`（复核失败）时的降级语义。
- 调整 `tests/executor.test.ts` / `tests/repository.test.ts` 若受影响（预期不变，因为只抽走编排、不改 `runQueue`/`listSessions` 本身）。

## 五、风险与回滚

- **风险**：油猴默认「不预演 + 不下载快照 + 无确认」放大了误删暴露面。但用户明确依赖 DeepSeek 官方页面的防误触，且删除前仍保留「归属校验 + 一次性重列 + `updatedAt` 比对 + 置顶保护」这些数据级闸门，不是裸删。快照开关仍可手动打开。
- **回滚**：全部改动集中在 `src/core/flow.ts`（新增）、`src/userscript/main.ts`、`src/cli/index.ts`（重写编排段）、`tests/`；core 纯函数可独立回滚，git 单提交即可整体 revert。

## 六、验收方式

1. `pnpm typecheck`、`pnpm test`、`pnpm build` 全绿。
2. 油猴端：停在会话页 → 点「执行删除」→ 无任何弹窗 → 会话被删 → 页面刷新回首页；开「下载快照」开关后仍走快照 + SAVED 门。
3. CLI 端：`--apply` 删除前后行为与当前一致（除重列从每项变一次性）；`--export-only` 与 preflight 行为不变。
