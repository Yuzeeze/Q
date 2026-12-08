import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError, atomicWrite, hasCode, withWriteLock } from './filesystem.ts';
import { stringifyJson } from './store.ts';

export const MAX_RSS_STATE_IDS = 1000;
const MAX_RSS_ID_LENGTH = 512;

const rssEntryIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_RSS_ID_LENGTH)
  .refine((value) => value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value), 'RSS 条目 ID 含有非法字符');

const rssStateFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  readIds: z.array(rssEntryIdSchema).max(MAX_RSS_STATE_IDS),
  starredIds: z.array(rssEntryIdSchema).max(MAX_RSS_STATE_IDS),
});

export const rssStatePatchSchema = z.strictObject({
  markRead: z.array(rssEntryIdSchema).max(200).optional(),
  markUnread: z.array(rssEntryIdSchema).max(200).optional(),
  toggleStar: rssEntryIdSchema.optional(),
  starIds: z.array(rssEntryIdSchema).max(200).optional(),
  unstarIds: z.array(rssEntryIdSchema).max(200).optional(),
});

export type RssStatePatch = z.infer<typeof rssStatePatchSchema>;

export interface RssState {
  readIds: string[];
  starredIds: string[];
}

export interface RssStateStore {
  load(): Promise<RssState>;
  update(patch: RssStatePatch): Promise<RssState>;
  clear(): Promise<RssState>;
}

function appendBoundedUnique(existing: readonly string[], additions: readonly string[], limit: number): string[] {
  if (additions.length === 0) return [...existing];
  const ordered = new Set<string>(existing);
  for (const id of new Set(additions)) {
    // Move newly added/touched IDs to the tail so FIFO eviction drops oldest entries first.
    ordered.delete(id);
    ordered.add(id);
  }
  const array = [...ordered];
  return array.length > limit ? array.slice(array.length - limit) : array;
}

function removeIds(existing: readonly string[], removals: readonly string[]): string[] {
  if (removals.length === 0) return [...existing];
  const drop = new Set(removals);
  return existing.filter((id) => !drop.has(id));
}

/**
 * Atomic-lock sidecar store for RSS read/starred state in `<dataDirectory>/rss-state.json`.
 * Strictly isolated from `workspace.json` to keep workspace snapshots lean.
 */
export function createRssStateStore(dataDirectory: string): RssStateStore {
  const primary = join(dataDirectory, 'rss-state.json');
  const lock = join(dataDirectory, 'rss-state.lock');

  async function readState(): Promise<RssState> {
    const raw = await readFile(primary, 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (raw === null) return { readIds: [], starredIds: [] };
    try {
      const parsed = rssStateFileSchema.parse(JSON.parse(raw));
      return {
        readIds: parsed.readIds,
        starredIds: parsed.starredIds,
      };
    } catch {
      throw new AppError(500, 'corrupt_rss_state', 'rss-state.json 格式损坏，请检查或重置订阅状态文件。');
    }
  }

  async function writeState(state: RssState): Promise<RssState> {
    const validated = rssStateFileSchema.parse({
      schemaVersion: 1,
      readIds: state.readIds,
      starredIds: state.starredIds,
    });
    await atomicWrite(primary, stringifyJson(validated), 0o600);
    return { readIds: validated.readIds, starredIds: validated.starredIds };
  }

  async function load(): Promise<RssState> {
    return readState();
  }

  async function update(patch: RssStatePatch): Promise<RssState> {
    const parsed = rssStatePatchSchema.safeParse(patch);
    if (!parsed.success) {
      throw new AppError(400, 'invalid_rss_state_patch', 'RSS 状态更新参数无效。');
    }
    const { markRead, markUnread, toggleStar, starIds, unstarIds } = parsed.data;
    return withWriteLock(lock, async () => {
      const current = await readState();
      let readIds = current.readIds;
      let starredIds = current.starredIds;

      if (markRead && markRead.length > 0) {
        readIds = appendBoundedUnique(readIds, markRead, MAX_RSS_STATE_IDS);
      }
      if (markUnread && markUnread.length > 0) {
        readIds = removeIds(readIds, markUnread);
      }
      if (starIds && starIds.length > 0) {
        starredIds = appendBoundedUnique(starredIds, starIds, MAX_RSS_STATE_IDS);
      }
      if (unstarIds && unstarIds.length > 0) {
        starredIds = removeIds(starredIds, unstarIds);
      }
      if (toggleStar) {
        if (starredIds.includes(toggleStar)) {
          starredIds = starredIds.filter((id) => id !== toggleStar);
        } else {
          starredIds = appendBoundedUnique(starredIds, [toggleStar], MAX_RSS_STATE_IDS);
        }
      }

      return writeState({ readIds, starredIds });
    });
  }

  async function clear(): Promise<RssState> {
    return withWriteLock(lock, () => writeState({ readIds: [], starredIds: [] }));
  }

  return { load, update, clear };
}
