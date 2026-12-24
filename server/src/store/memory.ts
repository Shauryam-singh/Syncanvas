import type { OpEnvelope, RoomRole, SerializedDoc } from '@syncanvas/shared';
import {
  newId,
  type DocumentRecord,
  type DocumentSummary,
  type DocumentVersion,
  type SnapshotRecord,
  type Store,
  type User,
  type UserWithPassword,
} from './types.js';

type MemoryUser = User;
type MemoryDocument = DocumentRecord;
interface StoredOp {
  seq: number;
  envelope: OpEnvelope;
}

/**
 * The in-memory store.
 *
 * It is the default when no database is configured (tests, the browser smoke
 * test, local hacking). Access control and room semantics are identical to
 * Postgres; only durability differs.
 */
export class MemoryStore implements Store {
  readonly kind = 'memory' as const;

  private readonly users = new Map<string, MemoryUser>();
  private readonly documents = new Map<string, MemoryDocument>();
  private readonly memberships = new Map<string, Map<string, RoomRole>>();
  private readonly ops = new Map<string, StoredOp[]>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly snapshots = new Map<string, SnapshotRecord[]>();
  private readonly versions = new Map<string, DocumentVersion[]>();

  async createUser(displayName: string): Promise<User> {
    const user: User = {
      id: newId('user'),
      displayName: displayName.trim().slice(0, 40) || 'Guest',
      createdAt: new Date(),
    };
    this.users.set(user.id, user as MemoryUser);
    return user;
  }

  async createUserWithPassword(input: {
    displayName: string;
    email: string;
    passwordHash: string;
  }): Promise<User> {
    const user = {
      id: newId('user'),
      displayName: input.displayName.trim().slice(0, 40) || 'User',
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      createdAt: new Date(),
    };
    this.users.set(user.id, user as MemoryUser);
    return { id: user.id, displayName: user.displayName, createdAt: user.createdAt };
  }

  async user(id: string): Promise<User | null> {
    const u = this.users.get(id) as unknown as UserWithPassword | undefined;
    return u ? { id: u.id, displayName: u.displayName, createdAt: u.createdAt } : null;
  }

  async userByEmail(email: string): Promise<UserWithPassword | null> {
    const lower = email.toLowerCase();
    for (const u of this.users.values()) {
      const v = u as unknown as UserWithPassword;
      if (v.email?.toLowerCase() === lower) return v;
    }
    return null;
  }

  async renameUser(id: string, displayName: string): Promise<User | null> {
    const existing = this.users.get(id) as unknown as UserWithPassword | undefined;
    if (!existing) return null;
    const updated = {
      ...existing,
      displayName: displayName.trim().slice(0, 40) || existing.displayName,
    };
    this.users.set(id, updated as unknown as MemoryUser);
    return { id: updated.id, displayName: updated.displayName, createdAt: updated.createdAt };
  }

  async setUserPassword(userId: string, email: string, passwordHash: string): Promise<User | null> {
    const existing = this.users.get(userId) as unknown as UserWithPassword | undefined;
    if (!existing) return null;
    const updated = { ...existing, email: email.toLowerCase(), passwordHash };
    this.users.set(userId, updated as unknown as MemoryUser);
    return { id: updated.id, displayName: updated.displayName, createdAt: updated.createdAt };
  }

  async createDocument(input: {
    id: string;
    name: string;
    ownerId: string;
  }): Promise<DocumentRecord> {
    const document: DocumentRecord = {
      id: input.id,
      name: input.name.trim().slice(0, 80) || 'Untitled room',
      ownerId: input.ownerId,
      createdAt: new Date(),
    };
    this.documents.set(document.id, document);
    this.memberships.set(document.id, new Map([[input.ownerId, 'owner']]));
    return document;
  }

  async document(id: string): Promise<DocumentRecord | null> {
    return this.documents.get(id) ?? null;
  }

  async allDocuments(): Promise<DocumentRecord[]> {
    return [...this.documents.values()];
  }

  async documentsFor(userId: string): Promise<DocumentSummary[]> {
    const summaries: DocumentSummary[] = [];
    for (const [documentId, members] of this.memberships) {
      const role = members.get(userId);
      const document = this.documents.get(documentId);
      if (role && document) summaries.push({ document, role });
    }
    return summaries.sort(
      (a, b) => b.document.createdAt.getTime() - a.document.createdAt.getTime(),
    );
  }

  async membership(documentId: string, userId: string): Promise<RoomRole | null> {
    return this.memberships.get(documentId)?.get(userId) ?? null;
  }

  async grant(
    documentId: string,
    userId: string,
    role: Exclude<RoomRole, 'owner'>,
  ): Promise<RoomRole> {
    const members = this.memberships.get(documentId) ?? new Map<string, RoomRole>();
    this.memberships.set(documentId, members);
    const current = members.get(userId);
    // Never downgrade: a viewer invite cannot take an editor's rights away.
    const effective = current === 'owner' || current === 'editor' ? current : role;
    members.set(userId, effective);
    return effective;
  }

  async appendOperations(
    documentId: string,
    seq: number,
    envelopes: readonly OpEnvelope[],
  ): Promise<void> {
    const stored = this.ops.get(documentId) ?? [];
    const seen = this.seen.get(documentId) ?? new Set<string>();
    for (const envelope of envelopes) {
      if (seen.has(envelope.id)) continue;
      seen.add(envelope.id);
      stored.push({ seq, envelope });
    }
    this.ops.set(documentId, stored);
    this.seen.set(documentId, seen);
  }

  async loadOperations(documentId: string, afterSeq: number): Promise<OpEnvelope[]> {
    return (this.ops.get(documentId) ?? [])
      .filter((entry) => entry.seq > afterSeq)
      .map((entry) => entry.envelope);
  }

  async latestSeq(documentId: string): Promise<number> {
    return (this.ops.get(documentId) ?? []).reduce((max, entry) => Math.max(max, entry.seq), 0);
  }

  async saveSnapshot(documentId: string, seq: number, doc: SerializedDoc): Promise<void> {
    const snapshots = this.snapshots.get(documentId) ?? [];
    snapshots.push({ seq, doc });
    this.snapshots.set(documentId, snapshots);
  }

  async latestSnapshot(documentId: string): Promise<SnapshotRecord | null> {
    const snapshots = this.snapshots.get(documentId) ?? [];
    // Concurrent gateways can save snapshots out of order; the watermark, not
    // insertion order, decides which one is newest.
    return snapshots.reduce<SnapshotRecord | null>(
      (latest, snapshot) => (!latest || snapshot.seq >= latest.seq ? snapshot : latest),
      null,
    );
  }

  async compactOperations(documentId: string, throughSeq: number): Promise<number> {
    const stored = this.ops.get(documentId) ?? [];
    const kept = stored.filter((entry) => entry.seq > throughSeq);
    const removed = stored.length - kept.length;
    this.ops.set(documentId, kept);
    return removed;
  }

  async createDocumentVersion(input: {
    documentId: string;
    name: string;
    authorId: string;
    seq: number;
    doc: SerializedDoc;
  }): Promise<DocumentVersion> {
    const author = await this.user(input.authorId);
    const version: DocumentVersion = {
      id: newId('ver'),
      documentId: input.documentId,
      name: input.name.trim().slice(0, 80) || 'Version',
      authorId: input.authorId,
      authorName: author?.displayName ?? 'Unknown',
      seq: input.seq,
      doc: input.doc,
      createdAt: new Date(),
    };
    const list = this.versions.get(input.documentId) ?? [];
    list.unshift(version);
    this.versions.set(input.documentId, list);
    return version;
  }
  async listVersions(documentId: string): Promise<DocumentVersion[]> {
    return [...(this.versions.get(documentId) ?? [])];
  }
  async version(documentId: string, versionId: string): Promise<DocumentVersion | null> {
    return (this.versions.get(documentId) ?? []).find((v) => v.id === versionId) ?? null;
  }
  async deleteVersion(documentId: string, versionId: string): Promise<boolean> {
    const list = this.versions.get(documentId) ?? [];
    const next = list.filter((v) => v.id !== versionId);
    this.versions.set(documentId, next);
    return next.length !== list.length;
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}
