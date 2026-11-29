# 删除流程深度重构 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把两端重复的删除编排收拢到 `src/core/flow.ts` 单一实现，并让油猴端「点执行删除 = 直接删 → 删完刷新页面」。

**Architecture:** 新增一个 core 纯函数模块 `flow.ts`，承载「链接判定 → 删除前复核 → 快照捕获 → 删后复核 + reconcile」这条链；油猴 `main.ts` 与 CLI `index.ts` 保留各自的环境差异（DOM 落盘 / 文件落盘 / 报告 / progress），只把判定与复核语义换成对 `flow.ts` 的调用。删除前复核统一为「一次性重列 + 缓存 index」，消除 CLI 每项全量重拉的漂移。

**Tech Stack:** TypeScript (strict, ES2022)、vitest、无新依赖。

**Spec:** `docs/superpowers/specs/2026-11-29-delete-flow-refactor-design.md`

## Global Constraints

- 零新依赖。
- `src/core` 保持纯净：不得 import DOM 或 Node 专属 API（`flow.ts` 只用 `../core` 内模块与 `../core/types`）。
- Node >= 18；tsconfig strict、noUnusedLocals、noImplicitOverride。
- 每条任务结束必须 `pnpm typecheck`、`pnpm test`、`pnpm build` 全绿。
- 快照、删除接口、分页方言、报告结构、progress 协议、断点续跑协议均不改。
- CLI 安全姿态不变：仍默认 preflight、默认生成快照、批量 >5 需 `--yes`。

## Review Focus

以下是 spec 隐含、但没有专门测试覆盖、最可能咬到使用者的五类输入/失效模式。每一条都挂到拥有该代码的任务的测试里。

1. 会话在「预览之后、删除之前」被更新 → `assertDeletable` 因 `updatedAt` 变化抛错，`runQueue` 记为 `PRE_DELETE_VALIDATION_FAILED` 并中止整批（Task 2）。
2. 会话在预览后被置顶 → `assertDeletable` 抛「受保护」（Task 2）。
3. 快照捕获为空（`messageCount === 0`）→ `captureSnapshots` 抛「快照为空」，拒绝在没有备份时删除（Task 3）。
4. 删后复核接口失败（网络）→ `verifyAndReconcile` 让 `verify` 为 `undefined`，reconcile 把所有 `deleted`/`noop` 降级为 `failed`，绝不谎报「已删除」（Task 3）。
5. 输入含分享页 / 外站 / 非法链接 → `classifyLinks` 判 `reject`（`NOT_OWNED`），绝不进入删除队列（Task 1）。

---

### Task 1: `classifyLinks` — 统一链接判定

**Files:**
- Create: `src/core/flow.ts`
- Test: `tests/flow.test.ts`

**Interfaces:**
- Consumes: `buildIndex`（`src/core/guard.ts`）、`guardLink`、`GuardOutcome`（`src/core/guard.ts`）、`ParsedLink`/`SessionMeta`/`GuardCode`（`src/core/types.ts`）。
- Produces（后续任务依赖这些精确名字与类型）:

```ts
export type ClassifiedAction = 'delete' | 'reject' | 'skip';

export interface ClassifiedLink {
  link: ParsedLink;
  id?: string;
  title?: string;
  updatedAt?: number;
  pinned?: boolean;
  action: ClassifiedAction;
  code?: GuardCode | 'RESUME_DONE';
  detail?: string;
}

export function classifyLinks(
  links: ParsedLink[],
  index: Map<string, SessionMeta>,
  options: { protectPinned: boolean; doneIds?: ReadonlySet<string> },
): ClassifiedLink[]
```

`classifyLinks` 的行为契约（三条分支，与两端现状逐字段对齐）：

- **skip**（`link.kind === 'session'` 且 `link.id` 在 `doneIds`）：`{ link, id: link.id, title: meta?.title ?? link.id, updatedAt: meta?.updatedAt, pinned: meta?.pinned, action:'skip', code:'RESUME_DONE', detail:'断点续跑：该会话已完成，跳过' }`，`meta = index.get(link.id)`。
- **delete**（`guardLink` 返回 `ok && meta`）：`{ link, id: meta.id, title: meta.title, updatedAt: meta.updatedAt, pinned: meta.pinned, action:'delete', detail:'归属校验通过' }`。
- **reject**（其余一切）：`{ link, id: link.id, title: link.id, action:'reject', code: outcome.code, detail: outcome.detail }`。

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it } from 'vitest';
import { classifyLinks } from '../src/core/flow';
import { buildIndex } from '../src/core/guard';
import type { ParsedLink, SessionMeta } from '../src/core/types';

const A = 'a'.repeat(36);
const B = 'b'.repeat(36);
const sessions: SessionMeta[] = [
  { id: A, title: '普通会话', pinned: false, updatedAt: 100 },
  { id: B, title: '置顶会话', pinned: true, updatedAt: 200 },
];
const index = buildIndex(sessions);
const link = (id: string): ParsedLink => ({ raw: `https://chat.deepseek.com/a/chat/s/${id}`, kind: 'session', id });

describe('classifyLinks', () => {
  it('classifies an existing unpinned session as delete', () => {
    expect(classifyLinks([link(A)], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'delete', id: A, title: '普通会话', updatedAt: 100, pinned: false });
  });
  it('rejects an unknown id as NOT_FOUND', () => {
    expect(classifyLinks([link('c'.repeat(36))], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'NOT_FOUND' });
  });
  it('rejects a pinned session as PINNED_PROTECTED by default', () => {
    expect(classifyLinks([link(B)], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'PINNED_PROTECTED' });
  });
  it('allows a pinned session when protection is off', () => {
    expect(classifyLinks([link(B)], index, { protectPinned: false })[0])
      .toMatchObject({ action: 'delete', id: B });
  });
  it('rejects a share link as NOT_OWNED', () => {
    expect(classifyLinks([{ raw: 'x', kind: 'share', reason: '分享页只读' }], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'NOT_OWNED' });
  });
  it('skips a done session as RESUME_DONE', () => {
    expect(classifyLinks([link(A)], index, { protectPinned: true, doneIds: new Set([A]) })[0])
      .toMatchObject({ action: 'skip', code: 'RESUME_DONE', id: A });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test -- tests/flow.test.ts`
Expected: FAIL — `Cannot find module '../src/core/flow'`.

- [ ] **Step 3: 在 `src/core/flow.ts` 实现 `classifyLinks`**

按上面「行为契约」写分支；`skip` 与 `delete` 共用 `index.get(link.id)` 取 meta，`reject` 直接透传 `outcome.code`/`outcome.detail`。先只放 `classifyLinks` 与它的类型，其余函数在后续任务补进同一文件。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm test -- tests/flow.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/core/flow.ts tests/flow.test.ts
git commit -m "feat(core): add classifyLinks to unify link-to-action judgement"
```

---

### Task 2: `buildDeleteGate` + `assertDeletable` — 统一删除前复核

**Files:**
- Modify: `src/core/flow.ts`
- Test: `tests/flow.test.ts`

**Interfaces:**
- Consumes: `listSessions`（`src/core/repository.ts`）、`buildIndex`（`src/core/guard.ts`）。
- Produces:

```ts
export async function buildDeleteGate(
  transport: Transport,
  ids: readonly string[],
  onPage?: (page: number, collected: number) => void,
): Promise<SessionMeta[]>

export function assertDeletable(
  id: string,
  gateIndex: Map<string, SessionMeta>,
  expectedUpdatedAt: number,
  options: { protectPinned: boolean },
): void
```

行为：`buildDeleteGate` 就是「`listSessions(transport, { onPage, stopWhenFound: ids })` 的一次性重列」，返回原始 `SessionMeta[]`（调用方自行 `buildIndex`，油猴还需要原始数组更新 `state.sessions`）。`assertDeletable` 对单个 id 做三道闸：不在 `gateIndex` → 抛 `已不存在`；`protectPinned && meta.pinned` → 抛 `受保护`；`meta.updatedAt !== expectedUpdatedAt` → 抛 `已更新`。它取代 CLI 的每项全量重列 + `snapshotMatchesMeta`（因为 `expectedUpdatedAt` 就是原始列表的 `updatedAt`，与 `snapshotMatchesMeta` 比较的是同一对值）。

- [ ] **Step 1: 写失败测试**（复用 `tests/repository.test.ts` 的 `transportFor` 模式，见下方断言）

```ts
function gateTransport(pages: Array<Record<string, unknown>>) {
  return {
    async get<T>(): Promise<ApiResult<T>> {
      const page = pages.shift();
      if (!page) throw new Error('unexpected page request');
      return { http: 200, code: 0, data: page } as ApiResult<T>;
    },
    async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
  };
}

describe('assertDeletable', () => {
  it('passes an unchanged, unpinned session', () => {
    expect(() => assertDeletable(A, index, 100, { protectPinned: true })).not.toThrow();
  });
  it('throws when the session is no longer in the gate index', () => {
    expect(() => assertDeletable('c'.repeat(36), index, 100, { protectPinned: true })).toThrow(/已不存在/);
  });
  it('throws when a protected session is pinned', () => {
    expect(() => assertDeletable(B, index, 200, { protectPinned: true })).toThrow(/受保护/);
  });
  it('throws when updatedAt changed since the preview', () => {
    expect(() => assertDeletable(A, index, 101, { protectPinned: true })).toThrow(/已更新/);
  });
});

describe('buildDeleteGate', () => {
  it('stops paging once every gate id is found', async () => {
    const transport = gateTransport([{ chat_sessions: [{ id: A, updated_at: 100, pinned: false }], has_more: true }]);
    const sessions = await buildDeleteGate(transport, [A]);
    expect(sessions.map(s => s.id)).toEqual([A]);
  });
  it('walks every page when a gate id is missing', async () => {
    const transport = gateTransport([
      { chat_sessions: [{ id: A, updated_at: 100, seq_id: 2, pinned: false }], has_more: true, next_cursor: 1 },
      { chat_sessions: [{ id: B, updated_at: 90, seq_id: 1, pinned: false }], has_more: false },
    ]);
    const sessions = await buildDeleteGate(transport, ['c'.repeat(36)]);
    expect(sessions.map(s => s.id)).toEqual([A, B]);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test -- tests/flow.test.ts`
Expected: FAIL — `buildDeleteGate`/`assertDeletable` 未定义。

- [ ] **Step 3: 实现 `buildDeleteGate` + `assertDeletable`**

`buildDeleteGate` 直接委托 `listSessions(transport, { onPage, stopWhenFound: ids })`。`assertDeletable` 按三道闸顺序抛错，错误文案用中文：`\`${id} 已不存在或不再允许删除\``、`\`${id} 置顶会话受保护\``、`\`${id} 在确认后已更新\``。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm test -- tests/flow.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/core/flow.ts tests/flow.test.ts
git commit -m "feat(core): add buildDeleteGate and assertDeletable for the delete gate"
```

---

### Task 3: `captureSnapshots` + `verifyAndReconcile`

**Files:**
- Modify: `src/core/flow.ts`
- Test: `tests/flow.test.ts`

**Interfaces:**
- Consumes: `getMessages`/`verifyDeleted`（`src/core/repository.ts`）、`buildSnapshot`/`assertUsableBackups`/`Snapshot`（`src/core/snapshot.ts`）、`reconcileDeletedResults`（`src/core/executor.ts`）。
- Produces:

```ts
export async function captureSnapshots(
  transport: Transport,
  metas: SessionMeta[],
): Promise<Snapshot[]>

export async function verifyAndReconcile(
  transport: Transport,
  ids: string[],
  results: ExecResult[],
): Promise<{ results: ExecResult[]; verify?: Array<{ id: string; stillThere: boolean }> }>
```

行为：`captureSnapshots` 对每个 meta 做 `getMessages` + `buildSnapshot`，收集完后 `assertUsableBackups`（空快照即抛错，fail-closed）；这是油猴「删除前备份」语义，CLI 因有逐条 reuse/加密/落盘差异，**继续保留自己的循环，不用此函数**。`verifyAndReconcile` 先 `try` 跑 `verifyDeleted`（失败则 `verify = undefined`），再用 `reconcileDeletedResults(results, verify)` 返回。

- [ ] **Step 1: 写失败测试**

```ts
function messagesTransport(messages: unknown[]) {
  return {
    async get<T>(path: string): Promise<ApiResult<T>> {
      if (path.includes('history_messages')) {
        return { http: 200, code: 0, data: { chat_messages: messages } } as ApiResult<T>;
      }
      throw new Error('unexpected get: ' + path);
    },
    async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
  };
}

describe('captureSnapshots', () => {
  it('builds one snapshot per meta from its messages', async () => {
    const transport = messagesTransport([
      { message_id: 1, role: 'user', inserted_at: 1, fragments: [{ type: 'text', content: 'hi' }] },
    ]);
    const snapshots = await captureSnapshots(transport, [sessions[0]]);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ id: A, messageCount: 1 });
  });
  it('throws when a captured snapshot is empty', async () => {
    await expect(captureSnapshots(messagesTransport([]), [sessions[0]])).rejects.toThrow(/快照为空/);
  });
});

describe('verifyAndReconcile', () => {
  it('reconciles against a successful verification', async () => {
    const transport = gateTransport([{ chat_sessions: [], has_more: false }]);
    const results = [
      { id: A, status: 'deleted', attempts: 1, ms: 1 },
      { id: B, status: 'noop', attempts: 1, ms: 1 },
    ];
    const { results: out } = await verifyAndReconcile(transport, [A, B], results);
    expect(out.map(r => r.status)).toEqual(['deleted', 'deleted']);
  });
  it('degrades to failed when verification fails', async () => {
    const transport = {
      async get<T>(): Promise<ApiResult<T>> { throw new Error('network down'); },
      async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
    };
    const results = [{ id: A, status: 'deleted', attempts: 1, ms: 1 }];
    const { results: out, verify } = await verifyAndReconcile(transport, [A], results);
    expect(verify).toBeUndefined();
    expect(out[0]).toMatchObject({ status: 'failed', reason: 'VERIFY_FAILED' });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm test -- tests/flow.test.ts`
Expected: FAIL — 两函数未定义。

- [ ] **Step 3: 实现 `captureSnapshots` + `verifyAndReconcile`**

按上面「行为」实现，导入 `getMessages`/`verifyDeleted`/`buildSnapshot`/`assertUsableBackups`/`reconcileDeletedResults`。`verifyAndReconcile` 的 `verify` 失败时不抛、返回 `undefined`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm test -- tests/flow.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/core/flow.ts tests/flow.test.ts
git commit -m "feat(core): add captureSnapshots and verifyAndReconcile"
```

---

### Task 4: 油猴端接入 `flow.ts` + 行为变更

> 无 vitest 覆盖（`main.ts` 是 DOM 面板，不在测试目录里）；验证靠 `pnpm typecheck` + `pnpm build` + 浏览器手动验证。

**Files:**
- Modify: `src/userscript/main.ts`

**Interfaces:**
- Consumes: `classifyLinks`、`buildDeleteGate`、`assertDeletable`、`captureSnapshots`、`verifyAndReconcile`（`src/core/flow.ts`）；已有 `buildIndex`/`listSessions`/`getMessages`/`buildSnapshot`/`assertUsableBackups`/`reconcileDeletedResults`/`verifyDeleted` 等 import 在改完后按需删除未用项。

**行为变更（G1）与接线，按此顺序改 `src/userscript/main.ts`：**

- [ ] **Step 1: 默认不预演** — 第 174 行 `<input type="checkbox" id="dry" checked>` 去掉 `checked`。
- [ ] **Step 2: 默认不下载快照** — 第 218 行 `skipBox.checked = localStorage.getItem(SKIP_SNAPSHOT_KEY) === '1';` 改为 `skipBox.checked = localStorage.getItem(SKIP_SNAPSHOT_KEY) !== '0';`（默认 true；存 `'0'` 表示用户主动要快照）。change 监听里的 `setItem` 逻辑不变（仍写 `'1'`/`'0'`）。同步把「不下载快照」label 的警示文案改成描述「默认开启，删除不可恢复」。
- [ ] **Step 3: 去掉删除前确认** — 删除第 494–502 行的 `confirmed`/`prompt`/`confirm` 块；`targets.length > 5` 时不再弹 `DELETE` 输入框。`exceedsBatchLimit`（50 条硬上限）保留。
- [ ] **Step 4: `refresh()` 用 `classifyLinks`** — 把第 378–399 行的 `links.map(link => guardLink(...))` 换成 `classifyLinks(links, state.index, { protectPinned: true })` 再映射成 `Row[]`：
  - `action === 'delete' && item.id` → `{ link: item.link.raw, id: item.id, title: item.title ?? '', updatedAt: item.updatedAt, pinned: item.pinned, status: 'ok', detail: item.detail ?? '归属校验通过' }`
  - 其余 → `{ link: item.link.raw, id: item.id, title: item.id ?? item.link.raw.slice(0, 40), status: 'reject', code: item.code, detail: item.detail }`
- [ ] **Step 5: 删除前的冗余预检** — 删除第 527–535 行「对每个 target 再 `guardLink`」的循环（它用同一个 `state.index` 复检，是 `refresh()` 已做过的事，被 `beforeDelete` 的新鲜重列取代）。
- [ ] **Step 6: 快照路径用 `captureSnapshots`** — 把第 540–562 行的快照循环替换为：先解析 `const metas: SessionMeta[] = []`，对每个 `target` 取 `state.index.get(row.id!)`，取不到就 `throw new Error(...)`（保留原第 549 行的守卫）；然后 `const snapshots = await captureSnapshots(transport, metas)`，再 `download` + `askSaved` 门（门只在「不下载快照」关闭时出现，逻辑不变）。
- [ ] **Step 7: `beforeDelete` 用 `buildDeleteGate` + `assertDeletable`** — 第 571–596 行改为：

```ts
let gateIndex: Map<string, SessionMeta> | null = null;
const expectedUpdatedAt = new Map(targets.map(row => [row.id as string, row.updatedAt]));
const results = await runQueue(transport, ids, { intervalMs: 500, batchSize: 20, batchPauseMs: 10_000, retries: 2, shape: 'auto' }, {
  beforeDelete: async id => {
    if (!gateIndex) {
      const finalSessions = await buildDeleteGate(transport, ids, (page, collected) => setHint(`删除前复核… 第 ${page} 页 / ${collected} 条`));
      gateIndex = buildIndex(finalSessions);
      state.sessions = finalSessions;
      state.index = gateIndex;
    }
    assertDeletable(id, gateIndex, expectedUpdatedAt.get(id)!, { protectPinned: true });
  },
  onStart: (id, position, total) => setHint(`[${position + 1}/${total}] ${id.slice(0, 8)} …`),
  onResult: result => { /* 保持原第 598–604 行不变 */ },
});
```

- [ ] **Step 8: 删后复核用 `verifyAndReconcile`，成功后刷新页面** — 把第 608–639 行的 `applyVerification`/`verifyDeleted`/`reconcileDeletedResults` 换成：

```ts
const { results: reconciled, verify } = await verifyAndReconcile(transport, ids, results);
const corrections: AuditEvent[] = [];
for (let index = 0; index < results.length; index += 1) {
  if (results[index].status === reconciled[index].status) continue;
  const row = state.rows.find(item => item.id === reconciled[index].id);
  if (row) row.result = reconciled[index];
  corrections.push(execResultToAudit(reconciled[index]));
}
appendAudit(corrections);
renderRows();
const still = verify?.filter(entry => entry.stillThere).length ?? 0;
if (verify) {
  try {
    state.sessions = await listSessions(transport);
    state.index = buildIndex(state.sessions);
  } catch {
    setHint('会话列表刷新失败，不影响已完成的删除复核');
  }
}
setHint(`完成：已验证删除 ${reconciled.filter(r => r.status === 'deleted').length} 条，仍在列表 ${still} 条${verify ? '' : '（复核失败）'}${skipBox.checked ? '（未备份快照）' : ''}`);
if (verify && still === 0) location.reload();
```

- [ ] **Step 9: 删除完不再回退到预演** — 删除第 646 行 `finally` 块里的 `dryBox.checked = true;`（刷新页面时默认态已是不预演；失败路径也不该悄悄切回预演）。
- [ ] **Step 10: 清理未用 import** — 移除 `guardLink`、`getMessages`、`buildSnapshot`、`assertUsableBackups`、`reconcileDeletedResults`、`verifyDeleted` 中已不再引用的 import（`buildIndex`、`listSessions` 仍用到）。

- [ ] **Step 11: 验证**

Run: `pnpm typecheck && pnpm test && pnpm build`
Expected: 全绿（`flow.test.ts` 连同既有 15 个测试文件通过）。

手动验证（浏览器装油猴构建产物）：停在会话页 → 点「执行删除」→ 无弹窗 → 会话被删 → 页面刷新回首页；勾掉「不下载快照」后走快照 + 「已保存，继续删除」门。

- [ ] **Step 12: Commit**

```bash
git add src/userscript/main.ts
git commit -m "refactor(userscript): one-click delete, skip snapshot by default, use shared flow"
```

---

### Task 5: CLI 接入 `flow.ts`

> `index.ts` 是程序入口，无单测；验证靠 `pnpm typecheck` + `pnpm test`（既有测试不回归）+ `pnpm build`。

**Files:**
- Modify: `src/cli/index.ts`

**Interfaces:**
- Consumes: `classifyLinks`、`buildDeleteGate`、`assertDeletable`、`verifyAndReconcile`（`src/core/flow.ts`）；`buildIndex`（`src/core/guard.ts`）仍用于 `buildDeleteGate` 的返回。改完后移除不再使用的 `guardLink`、`verifyDeleted`、`reconcileDeletedResults` import（`snapshotMatchesMeta` 仍在快照 reuse 路径用到，保留）。

- [ ] **Step 1: plan 构造用 `classifyLinks`** — 把第 188–229 行的 `links.map(...)` 换成：

```ts
const plan: PlanItem[] = classifyLinks(links, index, { protectPinned: args.protectPinned, doneIds })
  .map(item => ({
    link: sanitizeLinkForReport(item.link),
    kind: item.link.kind,
    id: item.id,
    title: item.action === 'reject' ? item.title : maskTitle(item.title ?? '', args.maskTitle),
    updatedAt: item.updatedAt,
    pinned: item.pinned,
    action: item.action,
    code: item.code,
    detail: item.detail,
  }));
```

（`reject` 的 `title` 仍是 `link.id`，不脱敏，与现状一致；`skip`/`delete` 才 `maskTitle`。）

- [ ] **Step 2: `beforeDelete` 一次性重列 + `assertDeletable`** — 第 399–410 行改为在 `runQueue` 外先 `const expectedUpdatedAt = new Map(deletable.map(item => [item.id as string, item.updatedAt as number]));`，`runQueue` 的 hooks 里：

```ts
let gateIndex: Map<string, SessionMeta> | null = null;
// ...
beforeDelete: async id => {
  if (!gateIndex) gateIndex = buildIndex(await buildDeleteGate(transport, ids));
  assertDeletable(id, gateIndex, expectedUpdatedAt.get(id)!, { protectPinned: args.protectPinned });
},
```

（`snapshotMatchesMeta` 那段随之删除：`assertDeletable` 的 `updatedAt` 比较与它比较的是同一对「原始列表 vs 新鲜列表」值。）

- [ ] **Step 3: 删后复核用 `verifyAndReconcile`** — 第 433–471 行的 `verifyDeleted` try/catch 与 `reconcileDeletedResults` 换成：

```ts
let verify: Array<{ id: string; stillThere: boolean }> | undefined;
let verifyFailed = false;
if (mode === 'delete' && ids.length > 0) {
  const out = await verifyAndReconcile(transport, ids, results);
  verify = out.verify;
  verifyFailed = verify === undefined;
  if (verify) {
    appendAudit(verify.map(entry => ({
      ts: new Date().toISOString(),
      event: 'verify' as const,
      sessionId: entry.id,
      accountHash,
      status: entry.stillThere ? ('failed' as const) : ('deleted' as const),
      note: entry.stillThere ? '删除后仍在列表中' : '已从列表消失',
    })));
  }
  results = out.results;
  if (writing) {
    progress = mergeResults(progress, out.results, snapshotFiles, new Date(), true);
    persistProgress();
  }
}
```

保留原有的 corrections 审计追加（把 `results[index].status === reconciled[index].status` 的比较改为基于 `out.results` 与旧 `results` 的快照对比——实现时先保存旧 `results` 引用再做逐条差异审计，逻辑与第 456–465 行一致）。

- [ ] **Step 4: 清理未用 import** — 移除 `guardLink`、`verifyDeleted`、`reconcileDeletedResults`；`snapshotMatchesMeta` 保留。

- [ ] **Step 5: 验证**

Run: `pnpm typecheck && pnpm test && pnpm build`
Expected: 全绿。

CLI 手动验证：`--apply` 删除前后行为与当前一致（仅删除前重列从每项变一次性）；`--export-only` 与 preflight 行为不变。

- [ ] **Step 6: Commit**

```bash
git add src/cli/index.ts
git commit -m "refactor(cli): use shared classifyLinks/assertDeletable/verifyAndReconcile"
```

---

## Self-Review 结论

- **Spec 覆盖**：G1（油猴行为）→ Task 4；G2（抽共享编排器）→ Task 1–3；G3（CLI 一次性重列）→ Task 5 Step 2。非目标（CLI 安全姿态、协议、无新依赖）在 Global Constraints 明确不碰。
- **类型一致**：`classifyLinks`/`buildDeleteGate`/`assertDeletable`/`captureSnapshots`/`verifyAndReconcile` 的签名在 Task 1–3 定义，Task 4–5 按同名校用，无改名漂移。
- **Review Focus**：5 条失效模式各挂到 Task 1–3 的测试。
- **比例**：计划比设计文档短；核心函数只给签名 + 行为契约 + 测试断言，未誊写函数体。
