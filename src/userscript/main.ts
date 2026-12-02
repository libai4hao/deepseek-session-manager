import { tokenFromUserToken } from '../core/auth';
import { authHeaders } from '../core/http';
import { createFetchTransport } from '../core/transport';
import { dedupeLinks, parseLinks, splitLines } from '../core/parser';
import { buildIndex } from '../core/guard';
import { listSessions } from '../core/repository';
import { runQueue } from '../core/executor';
import { assertDeletable, buildDeleteGate, classifyLinks, GATE_TTL_MS, streamSnapshots, verifyAndReconcile } from '../core/flow';
import { HARD_BATCH_LIMIT, exceedsBatchLimit } from '../core/batch';
import { locateSession, sessionIdFromHref } from './sidebar';
import type { ExecResult, ParsedLink, SessionMeta, Transport } from '../core/types';
import { execResultToAudit, toAuditLine, type AuditEvent } from '../core/audit';

const HOST_ID = 'dsx-host';
// Injected by scripts/build.mjs so the panel can show which build is actually running
// (the "I updated but it still behaves the old way" case is otherwise undiagnosable).
declare const __DSX_VERSION__: string;
const VERSION = typeof __DSX_VERSION__ === 'string' ? __DSX_VERSION__ : 'dev';
const AUDIT_KEY = 'dsx:audit:v1';
const AUDIT_CAP = 200;
// Skip snapshot download and its SAVED confirmation by default: deleting is the primary
// job, and DeepSeek's own page already guards against accidental clicks. Storing '0' opts
// back into the snapshot (a stated preference remembered across reloads).
const SKIP_SNAPSHOT_KEY = 'dsx:skip-snapshot:v1';

interface Row {
  link: string;
  id?: string;
  title: string;
  updatedAt?: number;
  pinned?: boolean;
  status: 'ok' | 'reject';
  code?: string;
  detail?: string;
  result?: ExecResult;
}

const state = {
  rows: [] as Row[],
  sessions: [] as SessionMeta[],
  index: new Map<string, SessionMeta>(),
  previewToken: undefined as string | undefined,
  previewInput: '',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
}

function formatTime(updatedAt?: number): string {
  if (!updatedAt) return '-';
  return new Date(updatedAt * 1000).toLocaleString('zh-CN', { hour12: false });
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function download(name: string, content: string | BlobPart[], type = 'application/json'): void {
  // Blob parts are not concatenated by us: passing the array keeps the browser in charge of
  // the final buffer, so a 50-session export never needs one giant JS string.
  const blob = new Blob(Array.isArray(content) ? content : [content], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function readToken(): string | undefined {
  return tokenFromUserToken(localStorage.getItem('userToken'));
}

function makeTransport(token: string): Transport {
  return createFetchTransport({ headers: authHeaders(token), credentials: 'include' });
}

function readAuditLines(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(AUDIT_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === 'string') : [];
  } catch {
    return [];
  }
}

function appendAudit(events: AuditEvent[]): void {
  if (events.length === 0) return;
  try {
    const lines = readAuditLines().concat(events.map(toAuditLine)).slice(-AUDIT_CAP);
    localStorage.setItem(AUDIT_KEY, JSON.stringify(lines));
  } catch {
    // audit is best-effort; never block the delete flow on storage errors
  }
}

function mountShareNotice(): void {
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
  host.attachShadow({ mode: 'open' }).innerHTML = `
    <style>
      .card { font: 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #fff7ed; color: #7c2d12;
              border: 1px solid #fed7aa; border-radius: 10px; padding: 10px 12px; max-width: 280px; box-shadow: 0 6px 24px rgba(0,0,0,.12); }
    </style>
    <div class="card">这是分享页，只读。DSX 的定位与删除只对本人账号会话生效。</div>`;
  document.body.appendChild(host);
}

function mountPanel(): void {
  if (document.getElementById(HOST_ID)) return;

  const host = document.createElement('div');
  host.id = HOST_ID;
  // Right edge, vertically centred: the bottom-right corner was easy to miss under
  // DeepSeek's own composer and download bars (feedback 2026-11-29).
  host.style.cssText = 'position:fixed;right:16px;top:calc(50% - 23px);z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap { font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif; color: #111827; }
      .ball { width: 46px; height: 46px; border-radius: 50%; background: #111827; color: #fff; display: flex;
              align-items: center; justify-content: center; font-weight: 700; cursor: pointer; user-select: none;
              box-shadow: 0 8px 24px rgba(0,0,0,.18); letter-spacing: .5px; }
      .panel { position: fixed; right: 74px; top: 50%; transform: translateY(-50%); width: 380px; max-height: 72vh; display: none;
               flex-direction: column; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px;
               box-shadow: 0 12px 40px rgba(0,0,0,.16); overflow: hidden; }
      .panel.open { display: flex; }
      .head { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px;
              border-bottom: 1px solid #f3f4f6; font-weight: 600; }
      .head small { font-weight: 400; color: #6b7280; margin-left: 6px; }
      .head .ver { color: #c0c4cc; font-size: 11px; }
      .x { cursor: pointer; color: #9ca3af; font-size: 16px; padding: 0 4px; }
      textarea { margin: 10px 12px 6px; height: 84px; resize: vertical; border: 1px solid #e5e7eb; border-radius: 8px;
                 padding: 8px; font: 12px/1.5 ui-monospace, Consolas, monospace; outline: none; }
      textarea:focus { border-color: #93c5fd; }
      .bar { display: flex; gap: 8px; padding: 0 12px 8px; align-items: center; flex-wrap: wrap; }
      button { border: 1px solid #e5e7eb; background: #f9fafb; border-radius: 7px; padding: 5px 10px;
               cursor: pointer; font-size: 12px; color: #111827; }
      button:hover { background: #f3f4f6; }
      button:disabled { opacity: .5; cursor: not-allowed; }
      button.danger { background: #dc2626; border-color: #dc2626; color: #fff; }
      button.danger:hover { background: #b91c1c; }
      .dry { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #374151; }
      .dry.warn { color: #b45309; }
      .rows { max-height: 34vh; overflow: auto; border-top: 1px solid #f3f4f6; }
      .row { display: grid; grid-template-columns: 44px 1fr 74px; gap: 6px; padding: 7px 12px; border-bottom: 1px solid #f9fafb;
             align-items: center; }
      .row[data-locate] { cursor: pointer; }
      .row[data-locate]:hover { background: #fffbeb; }
      .row .tag { font-size: 11px; text-align: center; border-radius: 4px; padding: 1px 0; }
      .row .ok { background: #ecfdf5; color: #047857; }
      .row .reject { background: #fef2f2; color: #b91c1c; }
      .row .done { background: #eff6ff; color: #1d4ed8; }
      .row .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .row .sub { font-size: 11px; color: #9ca3af; }
      .empty { padding: 14px 12px; color: #9ca3af; font-size: 12px; }
      .foot { display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-top: 1px solid #f3f4f6; background: #fafafa; }
      .hint { flex: 1; font-size: 11px; color: #6b7280; overflow: hidden; line-height: 1.35;
              max-height: 44px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
              word-break: break-word; }
      .gatebox { padding: 10px 12px; border-top: 1px solid #f3f4f6; background: #fffbeb; font-size: 12px; color: #92400e; }
      .gatebox .gtxt { margin-bottom: 8px; line-height: 1.45; word-break: break-all; }
      .gatebox .gbtns { display: flex; gap: 8px; }
      .gatebox #gsave { background: #059669; border-color: #059669; color: #fff; }
    </style>
    <div class="wrap">
      <div class="ball">DSX</div>
      <div class="panel">
        <div class="head"><span>DeepSeek 会话管家<small>链接 → 侧栏定位 → 删除</small><small class="ver">v${VERSION}</small></span><span class="x">×</span></div>        <textarea placeholder="每行一个会话链接，例如：&#10;https://chat.deepseek.com/a/chat/s/&lt;id&gt;"></textarea>
        <div class="bar">
          <button id="fill">定位当前会话</button>
          <button id="preview">解析并预览</button>
          <label class="dry"><input type="checkbox" id="dry">仅预演（不删除）</label>
          <label class="dry warn" title="默认开启：不下载快照，删除不可恢复。取消勾选则在删除前先下载快照备份"><input type="checkbox" id="noshot">不下载快照</label>
        </div>
        <div class="rows"><div class="empty">粘贴链接后点「解析并预览」。</div></div>
        <div class="gatebox" hidden>
          <div class="gtxt"></div>
          <div class="gbtns"><button id="gsave">已保存，继续删除</button><button id="gcancel">取消</button></div>
        </div>
        <div class="foot">
          <button class="danger" id="apply">执行删除</button>
          <button id="stop" hidden title="处理完当前这一条后停下，已删的不会回滚">停止后续</button>
          <button id="audit">审计</button>
          <span class="hint"></span>
        </div>
      </div>
    </div>`;

  document.body.appendChild(host);

  const panel = shadow.querySelector<HTMLDivElement>('.panel')!;
  const ball = shadow.querySelector<HTMLDivElement>('.ball')!;
  const textarea = shadow.querySelector<HTMLTextAreaElement>('textarea')!;
  const rowsBox = shadow.querySelector<HTMLDivElement>('.rows')!;
  const hint = shadow.querySelector<HTMLSpanElement>('.hint')!;
  const dryBox = shadow.querySelector<HTMLInputElement>('#dry')!;
  const skipBox = shadow.querySelector<HTMLInputElement>('#noshot')!;
  const applyBtn = shadow.querySelector<HTMLButtonElement>('#apply')!;
  const previewBtn = shadow.querySelector<HTMLButtonElement>('#preview')!;
  const auditBtn = shadow.querySelector<HTMLButtonElement>('#audit')!;
  const fillBtn = shadow.querySelector<HTMLButtonElement>('#fill')!;
  const stopBtn = shadow.querySelector<HTMLButtonElement>('#stop')!;
  let deleting = false;
  let stopRequested = false;

  // The red button must not look live while dry-run is on: that silent no-op read as a
  // dead button in testing (2026-11-29), because the only feedback was one clipped line.
  const syncApplyLabel = (): void => {
    applyBtn.textContent = dryBox.checked ? '预演（不会删除）' : '执行删除';
    applyBtn.classList.toggle('danger', !dryBox.checked);
    applyBtn.title = dryBox.checked
      ? '当前是预演：点击只做提示，不会调用删除接口'
      : skipBox.checked
        ? '真正删除：跳过快照（配置已开），删除后复核并刷新页面'
        : '真正删除：先快照，再删除，删除后复核并刷新页面';
  };
  dryBox.addEventListener('change', syncApplyLabel);
  // Remembered across pages/reloads: this is a stated preference, not a per-delete choice.
  // Default ON (skip snapshot); only a stored '0' re-enables the snapshot + SAVED gate.
  skipBox.checked = localStorage.getItem(SKIP_SNAPSHOT_KEY) !== '0';
  skipBox.addEventListener('change', () => {
    localStorage.setItem(SKIP_SNAPSHOT_KEY, skipBox.checked ? '1' : '0');
    syncApplyLabel();
  });
  syncApplyLabel();

  const setHint = (text: string): void => {
    hint.textContent = text;
  };

  // The old flow asked for a typed "SAVED" in a native prompt. In testing that read as
  // "I clicked 确定 and nothing happened" (empty input cancels), so the confirmation is
  // an explicit in-panel button pair instead.
  const gateBox = shadow.querySelector<HTMLDivElement>('.gatebox')!;
  const gateText = shadow.querySelector<HTMLDivElement>('.gtxt')!;
  const gateSave = shadow.querySelector<HTMLButtonElement>('#gsave')!;
  const gateCancel = shadow.querySelector<HTMLButtonElement>('#gcancel')!;
  let gateResolve: ((ok: boolean) => void) | null = null;

  const closeGate = (ok: boolean): void => {
    gateBox.hidden = true;
    const resolve = gateResolve;
    gateResolve = null;
    resolve?.(ok);
  };

  const askSaved = (fileName: string): Promise<boolean> =>
    new Promise<boolean>(resolve => {
      gateText.textContent = `快照已下载：${fileName}。确认文件在浏览器下载列表里（不是“失败/已删除”）后点「已保存，继续删除」；点「取消」不会删除任何会话。`;
      gateBox.hidden = false;
      gateResolve = resolve;
    });

  gateSave.addEventListener('click', () => closeGate(true));
  gateCancel.addEventListener('click', () => closeGate(false));

  // Closing the panel while the snapshot confirmation is pending would otherwise leave
  // the delete flow awaiting forever with every button disabled.
  const hidePanel = (): void => {
    panel.classList.remove('open');
    if (!gateBox.hidden) closeGate(false);
  };

  ball.addEventListener('click', () => {
    if (panel.classList.contains('open')) hidePanel();
    else panel.classList.add('open');
  });
  shadow.querySelector('.x')!.addEventListener('click', hidePanel);

  const locate = async (id?: string): Promise<void> => {
    const target = id ?? state.rows.find(row => row.status === 'ok' && row.id)?.id;
    if (!target) {
      setHint('没有可定位条目，先解析预览');
      return;
    }

    setHint('在左侧会话栏定位…');
    const outcome = await locateSession(target);
    const short = target.slice(0, 8);

    if (outcome.found) {
      setHint(`已在侧栏定位 ${short}${outcome.scrolled ? `（滚动 ${outcome.steps} 步）` : ''}`);
    } else {
      setHint('侧栏只加载常用的约百条，未包含该会话；接口已确认存在，可直接删除');
    }
  };

  rowsBox.addEventListener('click', event => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-locate]');
    const id = row?.dataset.locate;
    if (id) void locate(id);
  });

  auditBtn.addEventListener('click', () => {
    const auditLines = readAuditLines();
    if (auditLines.length === 0) {
      setHint('暂无有效审计记录');
      return;
    }
    download(`dsx-audit-${stamp()}.jsonl`, auditLines.join('\n') + '\n', 'application/x-ndjson');
    setHint('审计已下载');
  });

  const renderRows = (): void => {
    if (state.rows.length === 0) {
      rowsBox.innerHTML = '<div class="empty">没有条目。</div>';
      return;
    }

    rowsBox.innerHTML = state.rows
      .map(row => {
        const tag = row.result
          ? row.result.status === 'deleted'
            ? 'done'
            : 'reject'
          : row.status === 'ok'
            ? 'ok'
            : 'reject';
        const label = row.result
          ? row.result.status
          : row.status === 'ok'
            ? '待删'
            : (row.code ?? '拒绝').toString().slice(0, 6);

        const sub = row.detail
          ? escapeHtml(row.detail)
          : `${escapeHtml(formatTime(row.updatedAt))}${row.pinned ? ' · 置顶' : ''}`;

        return `<div class="row"${row.id && row.status === 'ok' ? ` data-locate="${escapeHtml(row.id)}" title="点一下在左侧会话栏定位"` : ''}>
          <span class="tag ${tag}">${escapeHtml(label)}</span>
          <span><span class="title">${escapeHtml(row.title)}</span><br><span class="sub">${sub}</span></span>
          <span class="sub">${escapeHtml((row.id ?? '-').slice(0, 8))}</span>
        </div>`;
      })
      .join('');
  };

  const refresh = async (): Promise<void> => {
    if (deleting) {
      setHint('正在删除，请等这一批结束再刷新');
      return;
    }
    const token = readToken();
    if (!token) {
      setHint('未读到 userToken，请确认已登录');
      return;
    }

    previewBtn.disabled = true;
    applyBtn.disabled = true;
    setHint('读取会话列表…');

    // Empty box means "the session I am looking at", the same rule the delete button uses.
    if (textarea.value.trim() === '' && sessionIdFromHref(location.href)) {
      textarea.value = location.href;
    }

    try {
      const transport = makeTransport(token);
      // Capture the box once: parsing it again after the await would let an edit made
      // during loading produce rows for the old text but a previewInput for the new one,
      // which silently defeats the "输入已变化" check in apply.
      const inputSnapshot = textarea.value;
      const links: ParsedLink[] = dedupeLinks(parseLinks(splitLines(inputSnapshot)));
      const wanted = links.map(link => link.id).filter((id): id is string => Boolean(id));
      let earlyStop = false;
      // Preview stops as soon as every pasted link is matched; a link that is missing
      // still walks the whole list, because that is what turns into "不在列表".
      state.sessions = await listSessions(transport, {
        onPage: (page, collected) => setHint(`读取会话列表… 第 ${page} 页 / ${collected} 条`),
        stopWhenFound: wanted,
        onEarlyStop: () => {
          earlyStop = true;
        },
      });
      state.index = buildIndex(state.sessions);
      state.previewToken = token;
      state.previewInput = inputSnapshot;

      state.rows = classifyLinks(links, state.index, { protectPinned: true }).map(item => {
        if (item.action === 'delete' && item.id) {
          return {
            link: item.link.raw,
            id: item.id,
            title: item.title ?? '',
            updatedAt: item.updatedAt,
            pinned: item.pinned,
            status: 'ok' as const,
            detail: item.detail ?? '归属校验通过',
          };
        }
        return {
          link: item.link.raw,
          id: item.id,
          title: item.id ?? item.link.raw.slice(0, 40),
          status: 'reject' as const,
          code: item.code,
          detail: item.detail,
        };
      });

      renderRows();
      const okCount = state.rows.filter(row => row.status === 'ok').length;
      const okRows = state.rows.filter(row => row.status === 'ok' && row.id);
      let suffix = '';

      // Single target: locate it in the sidebar right away, that is the primary job.
      if (okRows.length === 1) {
        const located = await locateSession(okRows[0].id as string);
        okRows[0].detail = located.found ? '已定位到左侧会话栏' : '接口已确认存在（侧栏未加载该条）';
        renderRows();
        suffix = located.found ? '，已定位到侧栏' : '，侧栏未加载该条';
      }

      setHint(
        earlyStop
          ? `读到 ${state.sessions.length} 条即命中全部目标（未继续翻老会话），本次可删 ${okCount} 条${suffix}`
          : `${state.sessions.length} 条会话已读，本次可删 ${okCount} 条${suffix}`,
      );
    } catch (error) {
      setHint(`失败：${(error as Error).message}`);
    } finally {
      previewBtn.disabled = false;
      applyBtn.disabled = false;
    }
  };

  // 「定位当前会话」双态：盒子没被动过 → 定位当前页这条；用户粘了链接 → 先自动预览，
  // 再定位粘贴内容里的第一条可删会话（多条时取第一条）。
  const locateFromInput = async (): Promise<void> => {
    const currentId = sessionIdFromHref(location.href);
    const raw = textarea.value.trim();

    if (!raw || raw === location.href) {
      if (currentId) {
        if (!raw) textarea.value = location.href;
        await locate(currentId);
        return;
      }
      // 刚开、还没落库的会话没有 session id：退化成定位列表第一条。
      if (state.rows.filter(row => row.status === 'ok' && row.id).length === 0) await refresh();
      const first = state.rows.find(row => row.status === 'ok' && row.id);
      if (first) {
        await locate(first.id as string);
        return;
      }
      setHint('当前页面不是会话页，也没有可定位的会话；粘贴链接后再点一次会自动解析');
      return;
    }

    setHint('按输入内容自动解析并定位…');
    await refresh();
    const okRows = state.rows.filter(row => row.status === 'ok' && row.id);
    if (okRows.length === 1) return; // refresh() already located the single target
    if (okRows.length > 1) {
      await locate(okRows[0].id as string);
      return;
    }
    if (state.rows.length > 0) setHint(`未定位：${state.rows[0].detail ?? state.rows[0].code ?? '输入里没有可定位的会话'}`);
  };

  fillBtn.addEventListener('click', () => void locateFromInput());

  previewBtn.addEventListener('click', () => void refresh());

  stopBtn.addEventListener('click', () => {
    if (!deleting || stopRequested) return;
    stopRequested = true;
    stopBtn.disabled = true;
    // Closing the panel would not cancel anything: say what actually happens instead.
    setHint('已请求停止：当前这一条会处理完，之后的条目不再发送删除请求');
  });

  applyBtn.addEventListener('click', () => {
    if (deleting) return;
    void (async () => {
      if (dryBox.checked) {
        const pending = state.rows.filter(row => row.status === 'ok' && row.id).length;
        setHint(`预演中，未真删${pending ? `（待删 ${pending} 条）` : ''}；取消勾选「仅预演（不删除）」才会删`);
        return;
      }

      let targets = state.rows.filter(row => row.status === 'ok' && row.id);
      if (targets.length === 0) {
        // 直接点删除也要能用：输入框空就先用当前会话页的链接，再走同一套解析与闸门。
        if (textarea.value.trim() === '' && sessionIdFromHref(location.href)) {
          textarea.value = location.href;
        }
        setHint('按当前会话或输入链接自动解析…');
        await refresh();
        targets = state.rows.filter(row => row.status === 'ok' && row.id);
        if (targets.length === 0) {
          setHint('没有可删条目：粘贴会话链接，或停在目标会话页再点「执行删除」');
          return;
        }
      }

      if (exceedsBatchLimit(targets.length)) {
        setHint(`待删除 ${targets.length} 条，超过单次上限 ${HARD_BATCH_LIMIT}，请拆分后重试`);
        return;
      }

      const token = readToken();
      if (!token) {
        setHint('未读到 userToken');
        return;
      }
      if (token !== state.previewToken || textarea.value !== state.previewInput) {
        setHint('登录态或输入内容已变化，请重新解析并预览后再删除');
        return;
      }

      deleting = true;
      stopRequested = false;
      applyBtn.disabled = true;
      previewBtn.disabled = true;
      fillBtn.disabled = true;
      stopBtn.hidden = false;
      stopBtn.disabled = false;

      try {
        // The listing from refresh() is still the one the preview was built on
        // (previewToken/previewInput matched above), so reuse it instead of paying
        // another 14-page walk; the queue re-lists once right before DELETE.
        if (state.sessions.length === 0) {
          setHint('会话列表为空，已中止；请重新解析预览');
          return;
        }

        try {
          const transport = makeTransport(token);

          if (skipBox.checked) {
            // Default: no snapshot download, hence no SAVED gate either.
            setHint('已开启「不下载快照」，直接进入删除…');
          } else {
            setHint('生成快照…');
            // Fail closed: a target missing from the previewed index means the list changed
            // under us, so refuse to snapshot-and-delete rather than silently skip it.
            // Note: meta.updatedAt here is the preview-time value (the messages are fetched
            // fresh); the delete gate re-checks updatedAt right before DELETE and aborts if
            // it drifted, so the snapshot's timestamp is only decorative.
            const metas: SessionMeta[] = [];
            for (const row of targets) {
              const meta = state.index.get(row.id!);
              if (!meta) {
                throw new Error(`${(row.id ?? '').slice(0, 8)} 已不在最新会话列表中`);
              }
              metas.push(meta);
            }
            // Stream one snapshot at a time into blob parts: the array variant held every
            // session as an object, then as one JSON string, then as a Blob — three or four
            // copies of the whole backup at the worst possible moment.
            const parts: BlobPart[] = ['['];
            await streamSnapshots(transport, metas, (snapshot, index, total) => {
              setHint(`生成快照 ${index + 1}/${total}…`);
              parts.push(`${index === 0 ? '\n' : ',\n'}${JSON.stringify(snapshot)}`);
            });
            parts.push('\n]\n');

            const snapName = `dsx-snapshots-${stamp()}.json`;
            download(snapName, parts);
            setHint(`快照下载已触发：${snapName}；确认已保存后点面板里的「已保存，继续删除」`);
            if (!(await askSaved(snapName))) {
              setHint('未确认快照保存成功，已取消删除');
              return;
            }
          }

          const ids = targets.map(row => row.id as string);
          // Works with or without a snapshot: this is the updatedAt the user saw and confirmed.
          const expectedUpdatedAt = new Map(targets.map(row => [row.id as string, row.updatedAt]));

          setHint('开始删除…');
          // One listing builds the gate, refreshed once it is older than GATE_TTL_MS:
          // per-item re-listing tripled the wait (14 pages × 100) for no real gain, but a
          // cache with no expiry would keep deleting against a batch-start snapshot.
          let gateIndex: Map<string, SessionMeta> | null = null;
          let gateBuiltAt = 0;
          const refreshGate = async (): Promise<Map<string, SessionMeta>> => {
            const finalSessions = await buildDeleteGate(transport, ids, (page, collected) =>
              setHint(`删除前复核… 第 ${page} 页 / ${collected} 条`),
            );
            const index = buildIndex(finalSessions);
            gateIndex = index;
            gateBuiltAt = Date.now();
            state.sessions = finalSessions;
            state.index = index;
            return index;
          };
          const results = await runQueue(
            transport,
            ids,
            {
              intervalMs: 500,
              batchSize: 20,
              batchPauseMs: 10_000,
              retries: 2,
              shape: 'auto',
              shouldStop: () => stopRequested,
            },
            {
              beforeDelete: async id => {
                let index = gateIndex;
                if (!index || Date.now() - gateBuiltAt > GATE_TTL_MS) {
                  index = await refreshGate();
                }
                assertDeletable(id, index, expectedUpdatedAt.get(id)!, { protectPinned: true });
              },
              onStart: (id, position, total) => setHint(`[${position + 1}/${total}] ${id.slice(0, 8)} …`),
              onResult: result => {
                const row = state.rows.find(item => item.id === result.id);
                if (row) row.result = result;
                // Flush per item: closing the tab mid-run must not erase what was deleted.
                appendAudit([execResultToAudit(result)]);
                renderRows();
              },
            },
          );

          const { results: reconciled, verify } = await verifyAndReconcile(transport, ids, results);
          const corrections: AuditEvent[] = [];
          for (let index = 0; index < results.length; index += 1) {
            if (results[index].status === reconciled[index].status) continue;
            const row = state.rows.find(item => item.id === reconciled[index].id);
            if (row) row.result = reconciled[index];
            corrections.push(execResultToAudit(reconciled[index]));
          }
          appendAudit(corrections);
          results.splice(0, results.length, ...reconciled);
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
          const stopped = results.filter(r => r.reason === 'USER_STOP').length;
          setHint(`完成：已验证删除 ${reconciled.filter(r => r.status === 'deleted').length} 条，仍在列表 ${still} 条${stopped > 0 ? `，已按停止请求跳过 ${stopped} 条` : ''}${verify ? '' : '（复核失败）'}${skipBox.checked ? '（未备份快照）' : ''}`);
          // One-click delete done: refresh the page so the deleted session actually leaves
          // the sidebar. Only when the verify confirmed nothing is still there; a failed
          // verify keeps the page so the user can see which sessions are still listed.
          if (verify && still === 0) {
            location.reload();
          }
        } catch (error) {
          setHint(`执行异常中止：${(error as Error).message}`);
        }
      } finally {
        closeGate(false);
        deleting = false;
        stopRequested = false;
        stopBtn.hidden = true;
        syncApplyLabel();
        applyBtn.disabled = false;
        previewBtn.disabled = false;
        fillBtn.disabled = false;
      }
    })();
  });

  renderRows();
}

/**
 * DeepSeek is a SPA: switching conversations changes the URL without a page load, so a
 * one-shot highlight at boot only marks the session you arrived on. Watch the navigation
 * APIs instead of polling — `pushState`/`replaceState` plus `popstate` covers clicks,
 * back/forward and programmatic jumps.
 */
function watchRouteChanges(onNavigate: (sessionId: string) => void): void {
  let lastHref = location.href;

  const handle = (): void => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const id = sessionIdFromHref(location.href);
    if (id) onNavigate(id);
  };

  const wrap = (original: History['pushState']): History['pushState'] =>
    function patched(this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args);
      window.dispatchEvent(new Event('dsx:navigate'));
      return result;
    };

  history.pushState = wrap(history.pushState);
  history.replaceState = wrap(history.replaceState);
  window.addEventListener('popstate', handle);
  window.addEventListener('dsx:navigate', handle);
}

function boot(): void {
  if (location.pathname.startsWith('/share/')) {
    mountShareNotice();
    return;
  }
  mountPanel();

  const highlight = (id: string): void => {
    window.setTimeout(() => {
      void locateSession(id);
    }, 700);
  };

  // Feature 1: highlight the conversation you are currently reading in the sidebar.
  const currentId = sessionIdFromHref(location.href);
  if (currentId) highlight(currentId);

  // Feature 1b: keep doing it after in-app navigation, which used to leave the highlight
  // pinned to whatever session the tab was opened on.
  watchRouteChanges(highlight);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
