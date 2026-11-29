import type { GuardCode, ParsedLink, SessionMeta, Transport } from './types';
import { guardLink } from './guard';
import { listSessions } from './repository';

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
): ClassifiedLink[] {
  return links.map(link => {
    const meta = link.id ? index.get(link.id) : undefined;

    if (link.kind === 'session' && link.id && options.doneIds?.has(link.id)) {
      return {
        link,
        id: link.id,
        title: meta?.title ?? link.id,
        updatedAt: meta?.updatedAt,
        pinned: meta?.pinned,
        action: 'skip',
        code: 'RESUME_DONE',
        detail: '断点续跑：该会话已完成，跳过',
      };
    }

    const outcome = guardLink(link, index, { protectPinned: options.protectPinned });

    if (outcome.ok && outcome.meta) {
      return {
        link,
        id: outcome.meta.id,
        title: outcome.meta.title,
        updatedAt: outcome.meta.updatedAt,
        pinned: outcome.meta.pinned,
        action: 'delete',
        detail: '归属校验通过',
      };
    }

    return {
      link,
      id: link.id,
      title: link.id,
      action: 'reject',
      code: outcome.code,
      detail: outcome.detail,
    };
  });
}

export async function buildDeleteGate(
  transport: Transport,
  ids: readonly string[],
  onPage?: (page: number, collected: number) => void,
): Promise<SessionMeta[]> {
  return listSessions(transport, { onPage, stopWhenFound: ids });
}

export function assertDeletable(
  id: string,
  gateIndex: Map<string, SessionMeta>,
  expectedUpdatedAt: number,
  options: { protectPinned: boolean },
): void {
  const meta = gateIndex.get(id);
  if (!meta) {
    throw new Error(`${id} 已不存在或不再允许删除`);
  }
  if (options.protectPinned && meta.pinned) {
    throw new Error(`${id} 置顶会话受保护`);
  }
  if (meta.updatedAt !== expectedUpdatedAt) {
    throw new Error(`${id} 在确认后已更新`);
  }
}
