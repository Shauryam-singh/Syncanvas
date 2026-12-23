import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { OpEnvelope } from '@syncanvas/shared';
import { createIndexedDbOutbox, createMemoryOutbox, type OutboxStore } from './outbox';
import { SyncClient } from './syncClient';

function envelope(id: string, wall: number): OpEnvelope {
  return {
    id,
    actorId: 'user_1',
    hlc: { wall, counter: 0, actorId: 'user_1' },
    op: { kind: 'setProp', objectId: 'a', prop: 'x', value: wall },
  };
}

class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  get messages(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function outboxStoreTests(name: string, make: () => OutboxStore): void {
  describe(name, () => {
    const scope = `${name}-${Math.random()}`;

    it('stores, scopes, marks sent and deletes entries', async () => {
      const store = make();
      const first = envelope('op_first', 1);
      const second = envelope('op_second', 2);
      await store.put({
        id: first.id,
        scope,
        envelope: first,
        undoable: true,
        sent: false,
        queuedAt: 1,
      });
      await store.put({
        id: second.id,
        scope: 'other-scope',
        envelope: second,
        undoable: false,
        sent: false,
        queuedAt: 2,
      });

      const loaded = await store.load(scope);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.id).toBe(first.id);
      expect(loaded[0]?.undoable).toBe(true);

      await store.markSent([first.id, 'missing'], true);
      expect((await store.load(scope))[0]?.sent).toBe(true);
      await store.markSent([first.id], false);
      expect((await store.load(scope))[0]?.sent).toBe(false);

      await store.delete([first.id]);
      expect(await store.load(scope)).toEqual([]);
    });
  });
}

outboxStoreTests('IndexedDB outbox', () => {
  const store = createIndexedDbOutbox();
  if (!store) throw new Error('IndexedDB is unavailable');
  return store;
});
outboxStoreTests('in-memory outbox', createMemoryOutbox);

describe('sync client outbox hydration', () => {
  const scope = `hydrate-${Math.random()}`;

  it('restores offline edits, replays them on join and prunes them on ack', async () => {
    const store = createMemoryOutbox();
    const first = envelope('op_offline_1', 1);
    const second = envelope('op_offline_2', 2);
    await store.put({
      id: first.id,
      scope,
      envelope: first,
      undoable: true,
      sent: false,
      queuedAt: 1,
    });
    await store.put({
      id: second.id,
      scope,
      envelope: second,
      undoable: true,
      sent: false,
      queuedAt: 2,
    });

    const sockets: FakeSocket[] = [];
    const hydrated: OpEnvelope[][] = [];
    const rejected: OpEnvelope[][] = [];
    const client = new SyncClient({
      url: 'ws://localhost:8080/ws',
      roomId: 'demo',
      token: 'token_ada',
      userId: 'user_1',
      outbox: store,
      outboxScope: scope,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      onHydrate: (envelopes) => hydrated.push(envelopes),
      onRejected: (envelopes) => rejected.push(envelopes),
    });

    try {
      await client.hydrate();
      // Hydration must happen before the first edit so new HLCs are after
      // everything that was produced offline.
      const fresh = client.sendOps([{ kind: 'setProp', objectId: 'a', prop: 'x', value: 3 }], {
        undoable: true,
      });
      expect(fresh[0]?.hlc.wall).toBeGreaterThanOrEqual(2);

      client.connect();
      sockets[0]?.open();
      sockets[0]?.receive({
        t: 'welcome',
        userId: 'user_1',
        sessionId: 'sess_1',
        displayName: 'Ada',
        color: '#fff',
      });
      sockets[0]?.receive({
        t: 'joined',
        roomId: 'demo',
        name: 'Demo canvas',
        role: 'editor',
        snapshotSeq: 0,
        peers: [],
      });

      const batch = sockets[0]?.messages.find((entry) => entry.t === 'ops')?.ops as OpEnvelope[];
      expect(batch.map((entry) => entry.id)).toEqual([first.id, second.id, fresh[0]?.id]);
      expect(hydrated.flat().map((entry) => entry.id)).toEqual([first.id, second.id]);
      expect((await store.load(scope)).every((entry) => entry.sent)).toBe(true);

      sockets[0]?.receive({
        t: 'ack',
        roomId: 'demo',
        opIds: [first.id, second.id, fresh[0]?.id ?? ''],
        seq: 1,
      });
      expect(await store.load(scope)).toEqual([]);
      expect(rejected).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('notifies the store and clears durable rows for refused operations', async () => {
    const store = createMemoryOutbox();
    const first = envelope('op_bad', 1);
    await store.put({
      id: first.id,
      scope,
      envelope: first,
      undoable: true,
      sent: false,
      queuedAt: 1,
    });

    const sockets: FakeSocket[] = [];
    const rejected: OpEnvelope[][] = [];
    const client = new SyncClient({
      url: 'ws://localhost:8080/ws',
      roomId: 'demo',
      token: 'token_ada',
      userId: 'user_1',
      outbox: store,
      outboxScope: scope,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      onRejected: (envelopes) => rejected.push(envelopes),
    });

    try {
      await client.hydrate();
      client.connect();
      sockets[0]?.open();
      sockets[0]?.receive({
        t: 'welcome',
        userId: 'user_1',
        sessionId: 'sess_1',
        displayName: 'Ada',
        color: '#fff',
      });
      sockets[0]?.receive({
        t: 'joined',
        roomId: 'demo',
        name: 'Demo canvas',
        role: 'editor',
        snapshotSeq: 0,
        peers: [],
      });
      sockets[0]?.receive({
        t: 'error',
        code: 'forbidden',
        message: 'Viewers cannot edit this room.',
        opIds: [first.id],
      });

      expect(rejected.flat().map((entry) => entry.id)).toEqual([first.id]);
      expect(await store.load(scope)).toEqual([]);
    } finally {
      client.close();
    }
  });
});
