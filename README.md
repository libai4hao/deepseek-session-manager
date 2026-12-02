# DSX · DeepSeek 会话管家

[![CI](https://github.com/libai4hao/deepseek-session-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/libai4hao/deepseek-session-manager/actions/workflows/ci.yml)
[![Release](https://github.com/libai4hao/deepseek-session-manager/actions/workflows/release.yml/badge.svg)](https://github.com/libai4hao/deepseek-session-manager/actions/workflows/release.yml)

一个给 DeepSeek 网页版打的增强补丁，只做两件事：

1. **定位当前会话**：你正在读的这条会话，在左侧会话栏里高亮出来并滚到可见位置——长列表里翻找自己刚才那条，本来要靠肉眼。
2. **删除指定链接的会话**：粘贴一条本人会话链接，校验归属后删除这条个人聊天会话。

预演、快照、审计、限速不是目的，是第 2 件事的安全护栏。两端共用一套核心：油猴面板管单条、要人眼核对标题；CLI 管批量、要留档。

> 非官方增强，基于网页端内部接口；只对**本人账号**的会话生效，不做多账号代操作。

## 功能清单

| 功能 | 油猴 | CLI | 说明与边界 |
|---|---|---|---|
| 定位当前会话 | ✅ 进页自动高亮，按钮可重定位 | — | 侧栏只加载常用约百条；范围内可定位，范围外只提示，不阻断删除 |
| 定位指定链接 | ✅ 点预览行 / 点「定位当前会话」 | — | CLI 没有 UI，只按 session id 处理 |
| 删除指定链接会话 | ✅ | ✅ | 归属校验 + 快照 + 审计，见下方各闸门 |
| 链接解析 | ✅ | ✅ | 分 session / share / foreign / bad 四类；仿冒域名按 hostname 全等判定 |
| 裸 uuid 输入 | ✅ | ✅ | 无标题可核对，批量时仍逐条展示命中标题 |
| 分享页拒绝 | ✅ | ✅ | `/share/` 只读，无接口权限 |
| 归属校验 | ✅ | ✅ | 必须在本账号列表命中；未命中即拒绝，不盲删 |
| 置顶保护 | ✅ 固定开启 | ✅ `--include-pinned` 可关 | 置顶会话默认跳过 |
| 删除前快照 | ✅ 默认跳过，可勾选下载 | ✅ `snapshots/` | 油猴默认不备份、点删除即删；勾选后下载 JSON 并确认保存才删。CLI 仅实际执行时生成；失败、空快照或版本过期即中止删除 |
| 快照加密 | — | ✅ `--snapshot-encrypt` | scrypt + AES-256-GCM；固定参数与完整认证标签校验，文件名不含标题 |
| 仅导出（不删） | — | ✅ `--export-only` | 与 `--apply` 互斥；适合先备份后决定 |
| 预演（dry-run） | ✅ 默认不勾选，点删除即删 | ✅ 默认开启 | 不拉消息、不写快照、不调删除接口；油猴勾选后只预览，CLI 不加 `--apply` 即为预演 |
| 串行限速 | ✅ 500ms / 20 条 / 10s | ✅ 三个参数可配 | 不并发，宁可慢 |
| 删除形态自适应 | ✅ | ✅ | 422 → 单数体切数组体 |
| 鉴权失效中止 | ✅ | ✅ | `401` / `code 40003` → 余下标 `ABORTED` |
| 失败重试 | ✅ 2 次 | ✅ `--retries` | 5xx/429 退避 1/2/4s；403 冷却 30s |
| 删后复核 | ✅ | ✅ | 未复核或仍在列表的结果降级为失败，不记完成 |
| 审计 | ✅ 本地存储 + 下载 | ✅ `audit.jsonl` | 追加写、脱敏，账号只存 sha256 前 8 字节 |
| 批量确认 | — 油猴点删除即删，无二次确认（DeepSeek 官方页已有防误触） | ✅ `--yes` | 仅 CLI >5 条需 `--yes`；单次硬上限 50 条 |
| 断点续跑 | — | ✅ `--resume` | 只跳过带复核证据的完成项；快照 id 与更新时间必须匹配当前会话 |
| 持久安装 | ✅ 油猴 / MV3 壳 | — | 刷新不失效；MV3 产物在 `dist/extension/` |
| 标题打码 | — | ✅ `--mask-title` | 同时作用于报告、审计与快照文件名；不改变快照内容 |

## 快速开始

```bash
pnpm install
pnpm build        # 产出 dist/dsx.user.js、dist/dsx-cli.mjs、dist/extension/
pnpm test         # 运行全部单测
```

### 三种安装方式

| 方式 | 步骤 | 适用 |
|---|---|---|
| 一键安装 | 浏览器打开 `https://github.com/libai4hao/deepseek-session-manager/releases/latest/download/dsx.user.js`，Tampermonkey 弹安装页确认 | 普通用户，装完自动更新 |
| MV3 扩展（推荐自用） | `chrome://extensions` → 打开开发者模式 → 加载已解压的扩展 → 选 `dist/extension` | 刷新不失效，权限最小 |
| 油猴脚本（本地） | 装 Tampermonkey / Violentmonkey，把 `dist/dsx.user.js` 拖进脚本管理页 | 改脚本方便 |
| 临时注入 | 开发者工具粘 `dist/dsx.user.js` 全文执行 | 只做一次验证 |

MV3 壳没有额外权限：`content_scripts` 只匹配 `chat.deepseek.com`，不加 `host_permissions`，脚本走页面同源请求。

### 油猴端

1. 浏览器安装 Tampermonkey / Violentmonkey
2. 把 `dist/dsx.user.js` 拖进扩展的脚本管理页安装
3. 打开 `chat.deepseek.com` 任意会话，当前会话会在左侧会话栏自动高亮（站内切换会话后也会重新高亮），页面右侧中部出现 `DSX` 悬浮球
4. 打开会话页即可，默认 **不预演、不下载快照、无二次确认**——点 **执行删除** 就直接删除当前会话，删除成功并复核通过后自动刷新页面。链接框留空即按当前会话处理，粘贴了链接则按链接里的会话处理（未先预览时会自动解析）；防误触交给 DeepSeek 官方页面，本工具不再弹确认框。删除过程中底部出现 **停止后续**：点它只停止"还没发出去的条目"，当前这一条会处理完，已删的不会回滚；关掉面板**不会**取消任务。需要留档时取消勾选 **不下载快照**（选择会被记住）：删除前先逐条生成快照、以分块 Blob 下载成一个 JSON（不会把 50 条长会话同时堆在内存里），面板出现「已保存，继续删除 / 取消」，点前者才开始删除。想先看清楚再决定时勾选 **仅预演**：只列清单，不拉消息、不写快照、不调删除接口。也可以点 **定位当前会话**：链接框为空时定位当前这条（新会话没有 id 时退化为列表第一条）；框里已有粘贴内容时，会先自动预览、再定位输入里的第一条可定位会话。

### CLI 端

```bash
# 一次性导出登录态（cookie + localStorage.userToken）
npx playwright open --save-storage=auth.json https://chat.deepseek.com

# 预演：只列清单，不调删除接口
node dist/dsx-cli.mjs --state auth.json \
  --url "https://chat.deepseek.com/a/chat/s/<session-id>"

# 只导出快照，不删除
node dist/dsx-cli.mjs --state auth.json --url "<link>" --export-only

# 批量：链接清单一行一条
node dist/dsx-cli.mjs --state auth.json --file links.txt --apply --yes

# 中断后续跑：跳过已完成、复用已有快照
node dist/dsx-cli.mjs --state auth.json --file links.txt --apply --yes --resume

# 加密快照（口令不进命令行、不进报告）
DSX_SNAPSHOT_PASSWORD='...' node dist/dsx-cli.mjs --state auth.json --file links.txt --apply --yes --snapshot-encrypt

# 解密加密快照（默认输出同目录同名 .json）
DSX_SNAPSHOT_PASSWORD='...' node dist/dsx-cli.mjs snapshot decrypt --in dsx-out/snapshots/20260101_xxx.enc.json
```

PowerShell 里不能用上面那种 `VAR=值 命令` 前置赋值，也不能用行尾 `\` 续行：

```powershell
$env:DSX_SNAPSHOT_PASSWORD = "your-password"
node .\dist\dsx-cli.mjs --state .\auth.json --file .\links.txt --apply --yes --snapshot-encrypt
node .\dist\dsx-cli.mjs snapshot decrypt --in .\dsx-out\snapshots\20260101_xxx.enc.json
Remove-Item Env:DSX_SNAPSHOT_PASSWORD
```

也可用环境变量 `DSX_TOKEN` / `DSX_COOKIE` 代替 `--state`。从 storageState 取凭证时只读 `chat.deepseek.com` 的 `userToken`；Cookie 只带浏览器在 chat 站点删除请求上本来就会发的那些（`.deepseek.com` 域级 + `chat.deepseek.com` 主机级，且 `path` 覆盖 `/api/v0/chat_session/delete`、`expires` 未过期）——`api.` / `platform.` / `share.` 等子域专属 Cookie 与 `/account` 这类路径限定 Cookie 都不转发，需要时用 `DSX_COOKIE` 显式指定。常用选项见 `node dist/dsx-cli.mjs --help`；输出（`report.json`、`report.md`、`audit.jsonl`、`snapshots/`、`progress.json`）默认写到 `./dsx-out`。同一输出目录同时只允许一个进程：第二个进程会拿到 `输出目录已被另一个 dsx 进程占用` 并退出（码 2），避免两个进程互相覆盖 `progress.json`；异常退出留下的锁按"本机进程已死 / 超过 30 分钟"自动接管。

退出码：`0` 成功，`2` 部分失败或被拒绝，`3` 鉴权/接口失败。

## 安全模型

删除在 DeepSeek 侧**不可撤销**。CLI 把"阻止误删"放在"删得快"前面（默认预演、快照前置、`--yes` 确认）；油猴端按"删得快"设计——默认不预演、不备份、无二次确认，点删除即删、删完刷新，防误触交给 DeepSeek 官方页面。两端的共同底线是：

| 闸门 | 行为 |
|---|---|
| Dry-run 默认开（仅 CLI） | CLI 不加 `--apply` 不调删除接口、也不写快照；油猴已改为默认不预演、点删除即删（勾选"仅预演"才预演）。注意：CLI 的预演仍会创建输出目录并写 `report.json`/`report.md` 与 `audit.jsonl`（`plan` 事件），只是不删、不拉消息、不写快照 |
| 归属校验 | 列表未命中即拒绝，返回 `NOT_FOUND`，不会试着删一下看看 |
| 快照前置 | CLI 实际删除前先拉全文落盘，复用快照须匹配会话 id 与 `updatedAt`；油猴默认跳过快照（点删除即删，无确认），取消勾选"不下载快照"后才下载并要求确认保存 |
| 删除前校验 | 删除开始前重拉列表建立缓存，之后每次实际 POST 前用该缓存重验目标归属、置顶与 `updatedAt`；缓存超过 30s 会重新拉取再验，所以**校验新鲜度是"最后一次刷新 + 30 秒"**，不是逐请求实时校验。目标消失、归属变化、已更新或已被置顶即拒绝（单条跳过，连续 3 条才会中止整批） |
| 批量确认 | 仅 CLI 超过 5 条需 `--yes`；单次硬上限 50 条；油猴无二次确认 |
| 置顶保护 | `pinned` 会话默认跳过，`--include-pinned` 才处理 |
| 删除超时 | 请求已发出但等不到响应时记为"结果未知"，只有删后复核确认目标已消失才改判为成功（`VERIFIED_AFTER_TIMEOUT`）；普通的 4xx/5xx 失败不会被改成成功 |
| 审计与脱敏 | 只记会话 id/标题/时间/结果；token、cookie 从不落盘；错误文本过 `redactSecrets`（含 `password`/`sig`/`api_key` 等通用凭据参数）；`--mask-title` 把标题整段替换为 `***`；`report.md` 的表格字段统一转义，标题里的 `\|`、换行、HTML 标签不会破坏结构 |

**数据落在哪**：快照是明文全文，CLI 写在 `dsx-out/snapshots/`，油猴走浏览器下载目录；加 `--snapshot-encrypt` 后落盘的是 `*.enc.json`（scrypt 派生密钥 + AES-256-GCM，口令只存在环境变量）。审计在 CLI 是 `audit.jsonl`，在油猴是 `chat.deepseek.com` 域下的 `localStorage`（只含会话 id、标题、时间、结果，不含凭证）。两处都由 `.gitignore` 或站点隔离兜住，但需要自己定期清理。

## 已知边界

- **接口非官方**，字段与参数会变。列表分页存在 `before_seq_id` 与 `lte_cursor.updated_at` 两套写法，删除 body 存在单数与数组两种形态；本工具运行时探测并缓存，但仍需以线上实测为准（见 [docs/api-notes.md](docs/api-notes.md)）。
- **分享页只读**，`/share/...` 无接口权限，只能定位与提取。
- **不承诺可还原**：快照留档用于查证；从快照重建会话需要逐条 completion 与 PoW，成本高且顺序难还原，未实现。
- **风控**：高频删除可能触发验证码或临时限制；工具默认串行与分批，但不保证零风险。
- **侧栏不是无限列表**：实测只加载约 100 条，滚动未观察到追加加载，更早的会话可能只在接口里有。所以定位只在已加载范围内有效，找不到时提示“侧栏未加载”，存在性仍只认 `fetch_page`，不影响删除。
- **默认明文**：快照与审计默认是明文落盘；`--snapshot-encrypt` 只加密快照，审计仍明文（但只有 id、标题、时间、结果）。涉密会话建议开启加密并定期清档。
- **加密口令不可找回**：`DSX_SNAPSHOT_PASSWORD` 丢了，`*.enc.json` 就解不开；文件头只有 KDF 参数，没有校验位以外的线索。口令在手上时用 `dsx snapshot decrypt --in <file>` 还原成明文 JSON。
- **MV3 壳不自动更新**：`dist/extension` 是本地加载的目录，代码更新后要在 `chrome://extensions` 点重新加载。

## 仓库结构

```
src/core/        纯逻辑：parser / http / repository / guard / executor / snapshot / audit（双端可用，不含 node: 导入）
src/userscript/  油猴面板与 MV3 content script 共用（Shadow DOM，单文件产物）
src/cli/         命令行：参数、storageState 解析、输出目录锁、快照加解密、断点续跑、报告（可用 node: 能力）
tests/           vitest 单测
docs/            方案、接口、选型、开源对照、开发计划、打包发布
scripts/build.mjs  esbuild 构建 + MV3 打包（dist/extension/）
```

## 文档

- [架构与状态机](docs/architecture.md)
- [接口现状与错误码](docs/api-notes.md)
- [开源项目对照](docs/open-source-comparison.md)
- [技术选型](docs/tech-selection.md)
- [开发计划与验收](docs/roadmap.md)
- [打包与发布手册](docs/release.md)

## 开发

```bash
pnpm typecheck    # tsc --noEmit
pnpm test         # vitest run（全部单测）
pnpm build        # esbuild + MV3 打包
```

## 免责声明

本项目与 DeepSeek 官方无关，调用的是网页端内部接口，可能随前端改版失效。请仅用于管理本人账号的自有数据，自行承担账号与数据风险；因误删造成的内容丢失无法恢复。

## English

DSX is a small enhancement layer for DeepSeek's web chat with exactly two jobs: highlight the conversation you are currently reading in the left sidebar, and delete the personal session behind a given chat URL. The userscript is built for speed — one click deletes the current session and refreshes the page, with no dry-run, no snapshot and no confirmation by default (DeepSeek's own page handles misclick protection). The CLI is built for safety — ownership checks, dry-run by default, snapshots, rate limiting and a JSONL audit trail, plus `--export-only`, `--resume` and AES-GCM encrypted snapshots. Both ship from one TypeScript core, as a userscript, an MV3 extension shell and a CLI. Unofficial; self-hosted; your own account only.
