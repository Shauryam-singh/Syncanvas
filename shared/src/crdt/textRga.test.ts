import { describe, expect, it } from 'vitest';
import { createSceneObject } from '../object.js';
import type { Op, OpEnvelope } from '../operations.js';
import { createDoc, docFingerprint, emptyDoc, mergeEnvelopes, toSceneState } from './doc.js';
import { deserializeDoc, serializeDoc } from './serialize.js';
import { projectTextChars } from './textRga.js';

function env(op: Op, id: string, wall: number, actor = 'a'): OpEnvelope {
  return { id, actorId: actor, hlc: { wall, counter: 0, actorId: actor }, op };
}

function textOf(doc: ReturnType<typeof emptyDoc>, objectId: string): string {
  return toSceneState(doc).objects.get(objectId)?.text ?? '';
}

describe('per-character text RGA', () => {
  it('inserts characters in order after a given character', () => {
    const base = env(
      { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'ab' }) },
      'c1',
      1,
    );
    const doc = mergeEnvelopes(emptyDoc(), [
      base,
      env({ kind: 'editText', objectId: 't', afterCharId: 'c1:0', insert: 'X' }, 'e1', 2),
      env({ kind: 'editText', objectId: 't', afterCharId: 'e1:0', insert: 'Y' }, 'e2', 3),
    ]);
    expect(textOf(doc, 't')).toBe('aXYb');
    expect(projectTextChars(doc.texts.get('t') as never).map((c) => c.charId)).toEqual([
      'c1:0',
      'e1:0',
      'e2:0',
      'c1:1',
    ]);
  });

  it('interleaves concurrent typing at the same cursor identically in any order', () => {
    const base = env(
      { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'A' }) },
      'c1',
      1,
    );
    const left = env(
      { kind: 'editText', objectId: 't', afterCharId: 'c1:0', insert: 'left' },
      'a1',
      2,
      'a',
    );
    const right = env(
      { kind: 'editText', objectId: 't', afterCharId: 'c1:0', insert: 'right' },
      'b1',
      2,
      'b',
    );

    const forward = mergeEnvelopes(emptyDoc(), [base, left, right]);
    const backward = mergeEnvelopes(emptyDoc(), [right, base, left]);
    expect(textOf(forward, 't')).toBe(textOf(backward, 't'));
    expect(textOf(forward, 't')).toBe('Arightleft');
    expect(docFingerprint(forward)).toBe(docFingerprint(backward));
  });

  it('deletes exact character ids and keeps them as hinges for later inserts', () => {
    const base = env(
      { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'abc' }) },
      'c1',
      1,
    );
    const remove = env(
      { kind: 'editText', objectId: 't', afterCharId: 'c1:0', deleteIds: ['c1:1'] },
      'd1',
      2,
    );
    const insert = env(
      { kind: 'editText', objectId: 't', afterCharId: 'c1:1', insert: 'X' },
      'e1',
      3,
    );
    for (const order of [
      [base, remove, insert],
      [insert, remove, base],
      [remove, insert, base],
    ]) {
      expect(textOf(mergeEnvelopes(emptyDoc(), order), 't')).toBe('aXc');
    }
  });

  it('deletes by count deterministically regardless of delivery order', () => {
    const base = env(
      { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'hello' }) },
      'c1',
      1,
    );
    const remove = env(
      { kind: 'editText', objectId: 't', afterCharId: 'c1:0', deleteCount: 2 },
      'd1',
      2,
    );
    expect(textOf(mergeEnvelopes(emptyDoc(), [base, remove]), 't')).toBe('hlo');
    expect(textOf(mergeEnvelopes(emptyDoc(), [remove, base]), 't')).toBe('hlo');
  });

  it('supports whole-string replace (legacy setProp and undo)', () => {
    const base = env(
      { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'one' }) },
      'c1',
      1,
    );
    const replace = env({ kind: 'setProp', objectId: 't', prop: 'text', value: 'two' }, 's1', 2);
    const undo = env({ kind: 'setProp', objectId: 't', prop: 'text', value: 'one' }, 'u1', 3);
    expect(textOf(mergeEnvelopes(emptyDoc(), [base, replace]), 't')).toBe('two');
    expect(textOf(mergeEnvelopes(emptyDoc(), [replace, base]), 't')).toBe('two');
    expect(textOf(mergeEnvelopes(emptyDoc(), [base, replace, undo]), 't')).toBe('one');
  });

  it('survives serialization through a full snapshot', () => {
    const doc = mergeEnvelopes(createDoc([]), [
      env(
        { kind: 'createObject', object: createSceneObject({ id: 't', type: 'text', text: 'ab' }) },
        'c1',
        1,
      ),
      env({ kind: 'editText', objectId: 't', afterCharId: 'c1:1', insert: '!' }, 'e1', 2),
    ]);
    const restored = deserializeDoc(JSON.parse(JSON.stringify(serializeDoc(doc))));
    expect(docFingerprint(restored)).toBe(docFingerprint(doc));
    expect(textOf(restored, 't')).toBe('ab!');
  });
});
