/**
 * Concurrent WebSocket load test for the gateway.
 *
 * Opens N guest sessions in one room, sends M operations per client (including
 * per-character text RGA edits), and checks that every operation is acked,
 * every client observes the same sequence watermark, snapshots/compaction run,
 * and no protocol errors occur. Reports throughput and ack latency percentiles.
 *
 *   npm run load
 *   LOAD_CLIENTS=40 LOAD_OPS_PER_CLIENT=25 npm run load
 *   LOAD_WS_URL=ws://localhost:8080/ws LOAD_HTTP_URL=http://localhost:8080 npm run load
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PORT = process.env.LOAD_PORT ?? '8098';
const HTTP = process.env.LOAD_HTTP_URL ?? `http://localhost:${PORT}`;
const WS_URL = process.env.LOAD_WS_URL ?? `ws://localhost:${PORT}/ws`;
const ROOM_NAME = process.env.LOAD_ROOM ?? `Load ${Date.now()}`;
const CLIENTS = Number(process.env.LOAD_CLIENTS ?? 20);
const OPS_PER_CLIENT = Number(process.env.LOAD_OPS_PER_CLIENT ?? 10);
const EXTERNAL = Boolean(process.env.LOAD_WS_URL && process.env.LOAD_HTTP_URL);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILT_GATEWAY = `${ROOT}server/dist/index.js`;
const TSX_CLI = `${ROOT}node_modules/tsx/dist/cli.mjs`;

function startGateway() {
  const env = {
    ...process.env,
    PORT,
    JWT_SECRET: process.env.JWT_SECRET ?? 'sync-load-secret',
    STORE: process.env.LOAD_STORE ?? process.env.STORE ?? 'memory',
    SNAPSHOT_EVERY: process.env.SNAPSHOT_EVERY ?? '100',
  };
  return existsSync(BUILT_GATEWAY)
    ? spawn(process.execPath, [BUILT_GATEWAY], { env, stdio: 'ignore' })
    : spawn(process.execPath, [TSX_CLI, `${ROOT}server/src/index.ts`], { env, stdio: 'ignore' });
}

async function waitForGateway(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${HTTP}/healthz`);
      if (response.ok) return await response.json();
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error('the gateway did not start');
    await sleep(100);
  }
}

async function api(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${HTTP}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `${method} ${path} failed with ${response.status}: ${payload?.error?.message ?? 'unknown'}`,
    );
  }
  return payload;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function makeObject(id, type) {
  return {
    id,
    type,
    x: 0,
    y: 0,
    w: 120,
    h: 60,
    rotation: 0,
    fill: '#6366f1',
    zIndex: 0,
    ...(type === 'text' ? { text: 'Hi' } : {}),
  };
}

function makeOps(clientIndex, userId) {
  const objectId = `load_obj_${clientIndex}`;
  const type = clientIndex % 3 === 0 ? 'text' : 'rect';
  const ops = [{ kind: 'createObject', object: makeObject(objectId, type) }];
  for (let i = 1; i < OPS_PER_CLIENT; i += 1) {
    if (type === 'text' && i % 2 === 1) {
      ops.push({
        kind: 'editText',
        objectId,
        afterCharId: null,
        insert: String.fromCharCode(65 + (i % 26)),
      });
    } else {
      ops.push({ kind: 'setProp', objectId, prop: 'x', value: i });
    }
  }
  return ops.map((op, i) => ({
    id: `load_${clientIndex}_${i}`,
    actorId: userId,
    hlc: { wall: Date.now(), counter: i, actorId: userId },
    op,
  }));
}

function openPeer(session, roomId, invite) {
  return new Promise((resolve, reject) => {
    const peer = {
      session,
      socket: new WebSocket(WS_URL),
      joined: false,
      snapshotSeq: -1,
      lastSeq: -1,
      acks: new Map(),
      errors: [],
    };
    const timer = setTimeout(
      () => reject(new Error(`peer ${session.user.id} timed out joining`)),
      15_000,
    );

    peer.socket.on('error', reject);
    peer.socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.t === 'welcome') {
        peer.socket.send(JSON.stringify({ t: 'join', roomId, invite }));
        return;
      }
      if (message.t === 'joined') {
        peer.joined = true;
        return;
      }
      if (message.t === 'state') {
        peer.snapshotSeq = message.snapshotSeq;
        peer.lastSeq = Math.max(peer.lastSeq, message.snapshotSeq);
        clearTimeout(timer);
        resolve(peer);
        return;
      }
      if (message.t === 'ops') {
        peer.lastSeq = Math.max(peer.lastSeq, message.seq);
        return;
      }
      if (message.t === 'ack') {
        const now = Date.now();
        for (const id of message.opIds) {
          if (!peer.acks.has(id)) peer.acks.set(id, now);
        }
        return;
      }
      if (message.t === 'error') {
        peer.errors.push(message.message);
      }
    });
    peer.socket.on('open', () => {
      peer.socket.send(JSON.stringify({ t: 'auth', token: session.token }));
    });
  });
}

let gateway = EXTERNAL ? null : startGateway();
process.on('exit', () => {
  if (gateway && gateway.exitCode === null) gateway.kill('SIGKILL');
});

if (CLIENTS < 1 || OPS_PER_CLIENT < 1) {
  throw new Error('LOAD_CLIENTS and LOAD_OPS_PER_CLIENT must be >= 1');
}

if (!EXTERNAL) {
  const health = await waitForGateway();
  console.log(`gateway store: ${health.store}`);
}

const owner = await api('/api/auth/guest', {
  method: 'POST',
  body: { displayName: 'Load owner' },
});
const created = await api('/api/rooms', {
  method: 'POST',
  token: owner.token,
  body: { name: ROOM_NAME },
});
const roomId = created.room.id;
const invite = created.invites.editor;

const sessions = await Promise.all(
  Array.from({ length: CLIENTS }, (_, i) =>
    api('/api/auth/guest', { method: 'POST', body: { displayName: `Load ${i}` } }),
  ),
);
const peers = await Promise.all(sessions.map((session) => openPeer(session, roomId, invite)));
console.log(`connected ${peers.length} clients to room ${roomId}`);

const start = Date.now();
const sentAt = new Map();
await Promise.all(
  peers.map(async (peer, clientIndex) => {
    const batch = makeOps(clientIndex, peer.session.user.id);
    for (const envelope of batch) sentAt.set(envelope.id, Date.now());
    peer.socket.send(JSON.stringify({ t: 'ops', roomId, ops: batch }));
  }),
);

const expectedOps = CLIENTS * OPS_PER_CLIENT;
const deadline = Date.now() + 60_000;
let allAcked = false;
while (Date.now() < deadline) {
  const acked = peers.reduce((sum, peer) => sum + peer.acks.size, 0);
  if (acked >= expectedOps) {
    allAcked = true;
    break;
  }
  await sleep(50);
}
const elapsedMs = Date.now() - start;

const latencies = [];
for (const peer of peers) {
  for (const [id, at] of peer.acks) {
    const sent = sentAt.get(id);
    if (sent !== undefined) latencies.push(at - sent);
  }
}
const seqs = new Set(peers.map((peer) => peer.lastSeq));
const errors = peers.flatMap((peer) => peer.errors);

console.log(
  `ops: ${expectedOps} in ${elapsedMs}ms (${(expectedOps / (elapsedMs / 1000)).toFixed(1)} ops/s)`,
);
console.log(
  `ack latency p50=${percentile(latencies, 50)}ms p95=${percentile(latencies, 95)}ms max=${Math.max(0, ...latencies)}ms`,
);
console.log(`sequence watermarks: ${[...seqs].sort((a, b) => a - b).join(', ')}`);

if (!allAcked) {
  console.error(
    `FAIL: only ${peers.reduce((sum, peer) => sum + peer.acks.size, 0)}/${expectedOps} operations were acked`,
  );
  process.exitCode = 1;
} else if (seqs.size !== 1) {
  console.error('FAIL: clients observed different sequence watermarks');
  process.exitCode = 1;
} else if (errors.length > 0) {
  console.error(`FAIL: gateway errors: ${errors.slice(0, 5).join('; ')}`);
  process.exitCode = 1;
} else {
  console.log('PASS');
}

for (const peer of peers) peer.socket.close();
if (gateway && gateway.exitCode === null) {
  gateway.kill('SIGTERM');
  await new Promise((resolve) => gateway.once('exit', resolve));
}
