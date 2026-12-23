import {
  isMutableProp,
  type MutableProp,
  type SceneObject,
  type SceneObjectType,
} from '../object.js';
import type { ObjectRecord, SceneDoc } from './doc.js';
import { type OrderEntry, type OrderOrigin } from './rga.js';
import type { Register, Stamp } from './register.js';
import {
  emptyTextRga,
  insertText,
  mergeTextDelete,
  type TextDelete,
  type TextInsert,
  type TextRga,
} from './textRga.js';

/**
 * A durable, JSON-safe representation of the whole CRDT document.
 *
 * Persisting only the projected scene would lose tombstone, register and RGA
 * metadata. A stale operation replayed after a restart could then overwrite a
 * newer value or resurrect a deleted object. This snapshot keeps every part of
 * the merge state (including the seen set and per-character text RGAs) so a
 * reload is indistinguishable from a replica that never stopped.
 */
export const SERIALIZED_DOC_VERSION = 2;
const LEGACY_DOC_VERSION = 1;

export interface SerializedStamp {
  wall: number;
  counter: number;
  actorId: string;
  opId: string;
}

export interface SerializedRegister<T = unknown> extends SerializedStamp {
  value: T;
}

export interface SerializedObjectRecord {
  id: string;
  birth: SerializedRegister<SceneObjectType> | null;
  death: SerializedStamp | null;
  props: Array<[MutableProp, SerializedRegister]>;
}

export interface SerializedOrderEntry extends SerializedStamp {
  objectId: string;
  origin: OrderOrigin;
}

export interface SerializedTextInsert extends SerializedStamp {
  charId: string;
  char: string;
  afterCharId: string | null;
}

export interface SerializedTextDelete extends SerializedStamp {
  afterCharId: string | null;
  deleteIds?: string[];
  deleteCount?: number;
  replace?: boolean;
}

export interface SerializedTextRga {
  inserts: SerializedTextInsert[];
  deletes: SerializedTextDelete[];
}

export interface SerializedDoc {
  version: typeof SERIALIZED_DOC_VERSION;
  objects: SerializedObjectRecord[];
  order: SerializedOrderEntry[];
  texts: Array<[string, SerializedTextRga]>;
  /** Every accepted operation id, so a reloaded replica can still ack resends. */
  seen: string[];
}

function toStamp(stamp: Stamp): SerializedStamp {
  return {
    wall: stamp.hlc.wall,
    counter: stamp.hlc.counter,
    actorId: stamp.hlc.actorId,
    opId: stamp.opId,
  };
}

function fromStamp(stamp: SerializedStamp): Stamp {
  return {
    hlc: { wall: stamp.wall, counter: stamp.counter, actorId: stamp.actorId },
    opId: stamp.opId,
  };
}

function toRegister<T>(register: Register<T>): SerializedRegister<T> {
  return { ...toStamp(register), value: register.value };
}

function cloneOrigin(origin: OrderOrigin): OrderOrigin {
  return origin.kind === 'after'
    ? { kind: 'after', objectId: origin.objectId }
    : { kind: origin.kind };
}

function serializeTextRga(rga: TextRga): SerializedTextRga {
  return {
    inserts: [...rga.inserts.values()]
      .sort((a, b) => (a.charId < b.charId ? -1 : a.charId > b.charId ? 1 : 0))
      .map((node) => ({
        ...toStamp(node),
        charId: node.charId,
        char: node.char,
        afterCharId: node.afterCharId,
      })),
    deletes: [...rga.deletes.values()]
      .sort((a, b) => (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0))
      .map((del) => ({
        ...toStamp(del),
        afterCharId: del.afterCharId,
        ...(del.deleteIds ? { deleteIds: [...del.deleteIds] } : {}),
        ...(del.deleteCount !== undefined ? { deleteCount: del.deleteCount } : {}),
        ...(del.replace !== undefined ? { replace: del.replace } : {}),
      })),
  };
}

/** Converts a document into a deterministic, JSON-safe value. */
export function serializeDoc(doc: SceneDoc): SerializedDoc {
  const objects = [...doc.objects.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map<SerializedObjectRecord>((record) => ({
      id: record.id,
      birth: record.birth ? toRegister(record.birth) : null,
      death: record.death ? toStamp(record.death) : null,
      props: [...record.props.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([prop, register]): [MutableProp, SerializedRegister] => [prop, toRegister(register)]),
    }));

  const order = [...doc.order.values()]
    .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))
    .map<SerializedOrderEntry>((entry) => ({
      ...toStamp(entry),
      objectId: entry.objectId,
      origin: cloneOrigin(entry.origin),
    }));

  const texts = [...doc.texts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map<[string, SerializedTextRga]>(([id, rga]) => [id, serializeTextRga(rga)]);

  return {
    version: SERIALIZED_DOC_VERSION,
    objects,
    order,
    texts,
    seen: [...doc.seen].sort(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStamp(value: unknown): SerializedStamp | null {
  if (!isRecord(value)) return null;
  const { wall, counter, actorId, opId } = value;
  if (typeof wall !== 'number' || !Number.isFinite(wall)) return null;
  if (typeof counter !== 'number' || !Number.isFinite(counter)) return null;
  if (typeof actorId !== 'string' || typeof opId !== 'string') return null;
  return { wall, counter, actorId, opId };
}

function readRegister<T>(
  value: unknown,
  validValue: (candidate: unknown) => boolean,
): Register<T> | null {
  const stamp = readStamp(value);
  if (!stamp || !isRecord(value) || !validValue(value.value)) return null;
  return { ...fromStamp(stamp), value: value.value as T };
}

function isObjectType(value: unknown): value is SceneObjectType {
  return value === 'rect' || value === 'ellipse' || value === 'line' || value === 'text';
}

function isPropValue(prop: MutableProp, value: unknown): boolean {
  return prop === 'fill' || prop === 'text'
    ? typeof value === 'string'
    : typeof value === 'number' && Number.isFinite(value);
}

function readOrigin(value: unknown): OrderOrigin | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'top' || value.kind === 'bottom') return { kind: value.kind };
  if (value.kind === 'after' && typeof value.objectId === 'string') {
    return { kind: 'after', objectId: value.objectId };
  }
  return null;
}

function readTextRga(value: unknown): TextRga | null {
  if (!isRecord(value) || !Array.isArray(value.inserts) || !Array.isArray(value.deletes)) {
    return null;
  }
  let rga = emptyTextRga();
  for (const raw of value.inserts) {
    const stamp = readStamp(raw);
    if (!stamp || !isRecord(raw)) return null;
    if (
      typeof raw.charId !== 'string' ||
      typeof raw.char !== 'string' ||
      raw.char.length !== 1 ||
      (raw.afterCharId !== null && typeof raw.afterCharId !== 'string')
    ) {
      return null;
    }
    const node: TextInsert = {
      ...fromStamp(stamp),
      charId: raw.charId,
      char: raw.char,
      afterCharId: raw.afterCharId as string | null,
    };
    const inserts = new Map(rga.inserts);
    inserts.set(node.charId, node);
    rga = { ...rga, inserts };
  }
  for (const raw of value.deletes) {
    const stamp = readStamp(raw);
    if (!stamp || !isRecord(raw)) return null;
    if (raw.afterCharId !== null && typeof raw.afterCharId !== 'string') return null;
    if (
      raw.deleteIds !== undefined &&
      (!Array.isArray(raw.deleteIds) || !raw.deleteIds.every((id) => typeof id === 'string'))
    ) {
      return null;
    }
    if (
      raw.deleteCount !== undefined &&
      (!Number.isInteger(raw.deleteCount) || (raw.deleteCount as number) < 0)
    ) {
      return null;
    }
    if (raw.replace !== undefined && typeof raw.replace !== 'boolean') return null;
    const del: TextDelete = {
      ...fromStamp(stamp),
      afterCharId: raw.afterCharId as string | null,
      ...(raw.deleteIds ? { deleteIds: raw.deleteIds as string[] } : {}),
      ...(raw.deleteCount !== undefined ? { deleteCount: raw.deleteCount as number } : {}),
      ...(raw.replace !== undefined ? { replace: raw.replace as boolean } : {}),
    };
    rga = mergeTextDelete(rga, del);
  }
  return rga;
}

/**
 * Rebuilds a document from a persisted snapshot.
 *
 * Version 1 snapshots (whole-string text registers) are upgraded to the
 * character RGA so existing Postgres snapshots remain readable. Throws on
 * malformed input instead of silently dropping CRDT metadata; a gateway that
 * cannot read its own snapshot should fall back to the operation log.
 */
export function deserializeDoc(value: unknown): SceneDoc {
  if (
    !isRecord(value) ||
    (value.version !== SERIALIZED_DOC_VERSION && value.version !== LEGACY_DOC_VERSION)
  ) {
    throw new Error('Unsupported snapshot document version');
  }
  if (!Array.isArray(value.objects) || !Array.isArray(value.order) || !Array.isArray(value.seen)) {
    throw new Error('Malformed snapshot document');
  }
  if (value.version === SERIALIZED_DOC_VERSION && !Array.isArray(value.texts)) {
    throw new Error('Malformed text RGAs in snapshot');
  }

  const objects = new Map<string, ObjectRecord>();
  for (const raw of value.objects) {
    if (!isRecord(raw) || typeof raw.id !== 'string') {
      throw new Error('Malformed object record in snapshot');
    }
    const birth =
      raw.birth === null ? null : readRegister<SceneObjectType>(raw.birth, isObjectType);
    if (raw.birth !== null && !birth) {
      throw new Error('Malformed object birth in snapshot');
    }
    if (!Array.isArray(raw.props)) throw new Error('Malformed object properties in snapshot');
    const props = new Map<MutableProp, Register<SceneObject[MutableProp]>>();
    for (const entry of raw.props) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error('Malformed property entry in snapshot');
      }
      const [prop, registerValue] = entry;
      if (typeof prop !== 'string' || !isMutableProp(prop)) {
        throw new Error('Malformed property name in snapshot');
      }
      const register = readRegister<SceneObject[MutableProp]>(registerValue, (candidate) =>
        isPropValue(prop, candidate),
      );
      if (!register) throw new Error('Malformed property register in snapshot');
      props.set(prop, register);
    }
    const deathStamp = raw.death === null ? null : readStamp(raw.death);
    if (raw.death !== null && !deathStamp) {
      throw new Error('Malformed object death in snapshot');
    }
    const death = deathStamp ? fromStamp(deathStamp) : null;
    objects.set(raw.id, { id: raw.id, birth, death, props });
  }

  const order = new Map<string, OrderEntry>();
  for (const raw of value.order) {
    if (!isRecord(raw) || typeof raw.objectId !== 'string') {
      throw new Error('Malformed order entry in snapshot');
    }
    const stamp = readStamp(raw);
    const origin = readOrigin(raw.origin);
    if (!stamp || !origin) throw new Error('Malformed order entry in snapshot');
    order.set(raw.objectId, { ...fromStamp(stamp), objectId: raw.objectId, origin });
  }

  const texts = new Map<string, TextRga>();
  if (value.version === SERIALIZED_DOC_VERSION) {
    for (const entry of value.texts as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
        throw new Error('Malformed text RGA entry in snapshot');
      }
      const rga = readTextRga(entry[1]);
      if (!rga) throw new Error('Malformed text RGA in snapshot');
      texts.set(entry[0], rga);
    }
  } else {
    for (const [objectId, record] of objects) {
      const register = record.props.get('text');
      if (!register || typeof register.value !== 'string') continue;
      let rga = mergeTextDelete(emptyTextRga(), {
        afterCharId: null,
        replace: true,
        hlc: register.hlc,
        opId: register.opId,
      });
      rga = insertText(rga, register.opId, null, register.value, {
        hlc: register.hlc,
        opId: register.opId,
      });
      texts.set(objectId, rga);
    }
  }

  if (!value.seen.every((id): id is string => typeof id === 'string')) {
    throw new Error('Malformed seen set in snapshot');
  }

  return { objects, order, texts, seen: new Set(value.seen) };
}

/** True when a value looks like a snapshot this version can load. */
export function isSerializedDoc(value: unknown): value is SerializedDoc {
  if (!isRecord(value)) return false;
  if (value.version === LEGACY_DOC_VERSION) {
    return Array.isArray(value.objects) && Array.isArray(value.order) && Array.isArray(value.seen);
  }
  return (
    value.version === SERIALIZED_DOC_VERSION &&
    Array.isArray(value.objects) &&
    Array.isArray(value.order) &&
    Array.isArray(value.texts) &&
    Array.isArray(value.seen)
  );
}
