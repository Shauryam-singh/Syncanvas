import type { EditTextOp } from '../operations.js';
import { compareStamps, type Stamp } from './register.js';

/**
 * One inserted character in a text object's RGA.
 *
 * `charId` is deterministic from the operation that inserted it:
 * `${opId}:${index}`. That keeps the wire format small (`editText` only names
 * an origin character) while giving every character a globally unique key that
 * later operations can reference.
 */
export interface TextInsert extends Stamp {
  readonly charId: string;
  readonly char: string;
  /** The character immediately preceding this one when it was inserted. */
  readonly afterCharId: string | null;
}

/**
 * One deletion in a text object's RGA, keyed by its operation id.
 *
 * `deleteIds` (precise character keys from the author's view) and `deleteCount`
 * (the first N visible characters after `afterCharId`) are both supported; a
 * `replace` deletes every character inserted at or before this stamp, which is
 * how whole-string `setProp('text', …)` and text undo are expressed.
 */
export interface TextDelete extends Stamp {
  readonly afterCharId: string | null;
  readonly deleteIds?: readonly string[];
  readonly deleteCount?: number;
  readonly replace?: boolean;
}

export interface TextRga {
  readonly inserts: ReadonlyMap<string, TextInsert>;
  readonly deletes: ReadonlyMap<string, TextDelete>;
}

export interface TextChar {
  readonly charId: string;
  readonly char: string;
}

export function emptyTextRga(): TextRga {
  return { inserts: new Map(), deletes: new Map() };
}

/** Deterministic character ids for the characters of one operation. */
export function textInsertIds(opId: string, text: string): string[] {
  return Array.from({ length: text.length }, (_, index) => `${opId}:${index}`);
}

export function mergeTextInsert(rga: TextRga, insert: TextInsert): TextRga {
  const current = rga.inserts.get(insert.charId);
  if (current && compareStamps(current, insert) > 0) return rga;
  const inserts = new Map(rga.inserts);
  inserts.set(insert.charId, insert);
  return { ...rga, inserts };
}

export function mergeTextDelete(rga: TextRga, del: TextDelete): TextRga {
  const current = rga.deletes.get(del.opId);
  if (current && compareStamps(current, del) >= 0) return rga;
  const deletes = new Map(rga.deletes);
  deletes.set(del.opId, del);
  return { ...rga, deletes };
}

/** Inserts `text` as one operation's characters after `afterCharId`. */
export function insertText(
  rga: TextRga,
  opId: string,
  afterCharId: string | null,
  text: string,
  stamp: Stamp,
): TextRga {
  let next = rga;
  textInsertIds(opId, text).forEach((charId, index) => {
    next = mergeTextInsert(next, {
      charId,
      char: text.charAt(index) as string,
      afterCharId,
      ...stamp,
    });
  });
  return next;
}

/** Canonical emission order of sibling characters: newer first, then char id. */
function compareSiblingDesc(a: TextInsert, b: TextInsert): number {
  const byStamp = compareStamps(a, b);
  if (byStamp !== 0) return -byStamp;
  return a.charId < b.charId ? -1 : a.charId > b.charId ? 1 : 0;
}

/** Canonical traversal order for inserts, optionally restricted by stamp. */
function sequenceOf(
  inserts: ReadonlyMap<string, TextInsert>,
  tombstones: ReadonlySet<string>,
  maxStamp: Stamp | null = null,
): TextInsert[] {
  const roots: TextInsert[] = [];
  const children = new Map<string, TextInsert[]>();

  for (const insert of inserts.values()) {
    if (maxStamp && compareStamps(insert, maxStamp) > 0) continue;
    const after = insert.afterCharId;
    if (after === null || after === insert.charId || !inserts.has(after)) {
      roots.push(insert);
      continue;
    }
    const siblings = children.get(after);
    if (siblings) siblings.push(insert);
    else children.set(after, [insert]);
  }

  roots.sort(compareSiblingDesc);
  for (const siblings of children.values()) siblings.sort(compareSiblingDesc);

  const emitted: TextInsert[] = [];
  const visited = new Set<string>();

  const walk = (initial: readonly TextInsert[]): void => {
    const stack = [...initial].reverse();
    while (stack.length > 0) {
      const node = stack.pop() as TextInsert;
      if (visited.has(node.charId)) continue;
      visited.add(node.charId);
      if (!tombstones.has(node.charId)) emitted.push(node);
      const kids = children.get(node.charId);
      if (kids) {
        for (let index = kids.length - 1; index >= 0; index -= 1) {
          stack.push(kids[index] as TextInsert);
        }
      }
    }
  };

  walk(roots);

  const all = [...inserts.values()].sort((a, b) => {
    const byStamp = compareStamps(a, b);
    return byStamp !== 0 ? byStamp : a.charId < b.charId ? -1 : a.charId > b.charId ? 1 : 0;
  });
  for (const insert of all) {
    if (maxStamp && compareStamps(insert, maxStamp) > 0) continue;
    if (visited.has(insert.charId)) continue;
    walk([insert]);
  }

  return emitted;
}

/**
 * Projects the text RGA onto the visible characters and their ids.
 *
 * Deletes are replayed in canonical stamp order, so the result depends only on
 * the *set* of merged operations — never on arrival order. Tombstoned nodes
 * stay as hinges while walking, so characters inserted after a deleted
 * character keep their relative position.
 */
export function projectTextChars(rga: TextRga): TextChar[] {
  const tombstones = new Set<string>();
  const deletes = [...rga.deletes.values()].sort((a, b) => compareStamps(a, b));

  for (const del of deletes) {
    if (del.replace) {
      for (const insert of rga.inserts.values()) {
        if (compareStamps(insert, del) < 0) tombstones.add(insert.charId);
      }
      continue;
    }
    if (del.deleteIds) {
      for (const charId of del.deleteIds) tombstones.add(charId);
      continue;
    }
    const count = del.deleteCount ?? 0;
    if (count <= 0) continue;
    const visible = sequenceOf(rga.inserts, tombstones, del);
    const origin =
      del.afterCharId === null ? -1 : visible.findIndex((c) => c.charId === del.afterCharId);
    let deleted = 0;
    for (let index = origin + 1; index < visible.length && deleted < count; index += 1) {
      const node = visible[index];
      if (!node) break;
      tombstones.add(node.charId);
      deleted += 1;
    }
  }

  return sequenceOf(rga.inserts, tombstones).map((node) => ({
    charId: node.charId,
    char: node.char,
  }));
}

/** The visible string of a text RGA. */
export function projectText(rga: TextRga): string {
  return projectTextChars(rga)
    .map((entry) => entry.char)
    .join('');
}

/**
 * Computes character-level operations that turn `chars` into `next`.
 *
 * The common prefix and suffix stay untouched; only the changed middle is
 * deleted by exact character id and re-inserted after the prefix's last char.
 */
export function diffTextOps(
  objectId: string,
  chars: readonly TextChar[],
  next: string,
): EditTextOp[] {
  const previous = chars.map((entry) => entry.char).join('');
  if (previous === next) return [];

  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const afterCharId = prefix > 0 ? (chars[prefix - 1]?.charId ?? null) : null;
  const removed = chars.slice(prefix, previous.length - suffix).map((entry) => entry.charId);
  const inserted = next.slice(prefix, next.length - suffix);

  const ops: EditTextOp[] = [];
  if (removed.length > 0) {
    ops.push({ kind: 'editText', objectId, afterCharId, deleteIds: removed });
  }
  if (inserted.length > 0) {
    ops.push({ kind: 'editText', objectId, afterCharId, insert: inserted });
  }
  return ops;
}

/** Canonical representation for `docFingerprint`. */
export function textRgaFingerprint(rga: TextRga): unknown {
  const inserts = [...rga.inserts.values()]
    .sort((a, b) => (a.charId < b.charId ? -1 : a.charId > b.charId ? 1 : 0))
    .map((node) => [
      node.charId,
      node.char,
      node.afterCharId,
      node.hlc.wall,
      node.hlc.counter,
      node.hlc.actorId,
      node.opId,
    ]);
  const deletes = [...rga.deletes.values()]
    .sort((a, b) => compareStamps(a, b))
    .map((del) => [
      del.afterCharId,
      del.deleteIds ?? null,
      del.deleteCount ?? null,
      del.replace ?? false,
      del.hlc.wall,
      del.hlc.counter,
      del.hlc.actorId,
      del.opId,
    ]);
  return { inserts, deletes };
}
