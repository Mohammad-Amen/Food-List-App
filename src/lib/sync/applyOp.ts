// PURE: no React Native / Expo / Firebase / SQLite imports, so it is unit-tested with node:test.
// One apply() for local and remote ops. Every op is idempotent and order-insensitive except
// where the seen-lock makes acceptance status-dependent; the seen snapshot (and list.state)
// reconcile exactly those cases. Unit-test with node:test.
import {
  canCheckItems,
  canEditItems,
  canMarkNotFound,
  canMarkSeen,
  canRenameList,
  canSend,
  isParticipant,
} from '../permissions.ts';
import type { ListStatus } from '../types.ts';

// ---------------------------------------------------------------- constants
/** A remote stamp may be at most this far ahead of the message's server commit time. */
export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
/** Stamps before this are garbage (also rejects 0 / negative / seconds-instead-of-ms). */
export const MIN_AT = Date.UTC(2024, 0, 1);
/** Snapshot items incl. tombstones (UI caps live items at 300; rules cap list.send at 300). */
export const MAX_SNAPSHOT_ITEMS = 600;
export const CATEGORIES: ReadonlySet<string> = new Set([
  'veg', 'meat', 'dairy', 'bakery', 'pantry', 'drinks', 'cleaning', 'other',
]);
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// ---------------------------------------------------------------- model
export type Uid = string;
/** LWW stamp: `at` = HLC ms of the author's device, `by` = author uid (never taken from the payload for the op itself). */
export interface Stamp { at: number; by: Uid }
export interface Content { name: string; quantity: number; unit: string; note: string; category: string }
/** One register for bought / not-found so the two can never both be true. */
export interface Tick { checked: boolean; checkedBy: Uid | null; notFound: boolean }

export interface ItemRec {
  id: string;
  addedBy: Uid;            // immutable
  createdAt: number;       // immutable (sort key)
  content: Content; contentAt: Stamp;          // LWW register
  replacedAt: Stamp | null;                    // max-register: last "replaced a not-found item" edit
  tick: Tick; tickAt: Stamp;                   // LWW register
  deleted: boolean;                            // tombstone; only the seen snapshot may clear it; never purged while the list exists
}

export interface ListRec {
  id: string; ownerId: Uid; ownerName: string; recipientId: Uid | null; recipientName: string | null;
  status: ListStatus;
  title: string; titleAt: Stamp;               // LWW register (frozen at seen)
  createdAt: number; sentAt: number | null; seenAt: number | null;
}

/** One list, addressed locally by the composite key (ownerId, id) — never by id alone. */
export interface ListDoc { list: ListRec; items: ReadonlyMap<string, ItemRec> }
export const listKey = (ownerId: Uid, listId: string) => `${ownerId}/${listId}`;

// ---------------------------------------------------------------- wire ops
/** Full list state. Used by list.send (status sent), list.seen (status seen, authoritative content) and list.state (anti-entropy). */
export interface Snapshot {
  title: string; titleAt: Stamp; status: 'sent' | 'seen';
  createdAt: number; sentAt: number; seenAt: number | null;
  items: ItemRec[];        // ALL items, tombstones included
}

interface Base { listId: string; owner: Uid; at: number }
export type Op =
  | (Base & { type: 'list.send'; snap: Snapshot })
  | (Base & { type: 'list.seen'; snap: Snapshot })
  | (Base & { type: 'list.state'; snap: Snapshot; want: boolean })
  | (Base & { type: 'list.rename'; title: string })
  | (Base & { type: 'item.add'; itemId: string; createdAt: number; content: Content })
  | (Base & { type: 'item.edit'; itemId: string; content: Content; replaces: boolean })
  | (Base & { type: 'item.del'; itemId: string })
  | (Base & { type: 'item.tick'; itemId: string; checked: boolean })
  | (Base & { type: 'item.notFound'; itemId: string; notFound: boolean });

export interface ApplyCtx {
  me: Uid;
  /** Author. Remote: message.from (server-verified). Local: me. NEVER read from the op payload. */
  from: Uid;
  /** Remote: message.to (must be me). Local: the other participant (me for a draft). */
  to: Uid;
  /** Remote: message.createdAt in ms (server time, rules force == request.time). Local: null. */
  serverAt: number | null;
  /** Handles of accepted members + me (from the membership docs), used when a list is created here. */
  names: ReadonlyMap<Uid, string>;
  /** True only while answering this device's own sync.request (restore): accept a list I own from its recipient. */
  restoring?: boolean;
}

export type ApplyResult =
  | {
      kind: 'applied'; doc: ListDoc; created: boolean; listChanged: boolean; changedItems: string[];
      reply: boolean; event: 'list.received' | 'list.seen' | null;
    }
  | { kind: 'noop'; reply: boolean }
  | { kind: 'rejected'; reason: string }
  | { kind: 'defer' };   // list unknown here: park the op locally (capped), retry when the list is created

// ---------------------------------------------------------------- ordering
export function cmpStamp(a: Stamp, b: Stamp): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.by !== b.by) return a.by < b.by ? -1 : 1;   // plain code-unit compare, same on every phone
  return 0;
}
const contentKey = (c: Content) => JSON.stringify([c.name, c.quantity, c.unit, c.note, c.category]);
const tickKey = (t: Tick) => JSON.stringify([t.checked, t.checkedBy, t.notFound]);
/** Total order on writes: (at, by, canonical value). Equal stamp AND value ⇒ same write ⇒ no-op. */
function wins(a: Stamp, aKey: string, b: Stamp, bKey: string): boolean {
  const c = cmpStamp(a, b);
  return c > 0 || (c === 0 && aKey > bKey);
}
function maxStamp(a: Stamp | null, b: Stamp | null): Stamp | null {
  if (!a) return b;
  if (!b) return a;
  return cmpStamp(a, b) >= 0 ? a : b;
}

/** What the UI shows as "not found": a later "replaced" edit hides an older not-found mark. Converges because both inputs do. */
export function effectiveNotFound(it: ItemRec): boolean {
  return it.tick.notFound && !(it.replacedAt !== null && cmpStamp(it.replacedAt, it.tickAt) > 0);
}

// ---------------------------------------------------------------- HLC (pure helpers; persist `last` in the same txn as the op)
export function hlcNext(last: number, now: number): number {
  return Math.max(now, last + 1);
}
/** Call only for ACCEPTED remote ops (a rejected far-future stamp must not move the clock). */
export function hlcObserve(last: number, op: Op): number {
  let m = Math.max(last, op.at);
  if ('snap' in op) {
    m = Math.max(m, op.snap.titleAt.at);
    for (const it of op.snap.items) m = Math.max(m, it.contentAt.at, it.tickAt.at, it.replacedAt?.at ?? 0);
  }
  return m;
}

// ---------------------------------------------------------------- parsing (untrusted Firestore map → typed op)
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isText = (v: unknown, min: number, max: number): v is string =>
  typeof v === 'string' && v.length <= max && v.trim().length >= min;

function pStamp(v: unknown): Stamp | null {
  return isRec(v) && isInt(v.at) && isId(v.by) ? { at: v.at, by: v.by } : null;
}
function pContent(v: unknown): Content | null {
  if (!isRec(v)) return null;
  const { name, quantity, unit, note, category } = v;
  if (!isText(name, 1, 60) || !isText(unit, 0, 20) || !isText(note, 0, 200)) return null;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0 || quantity > 9999) return null;
  if (typeof category !== 'string' || !CATEGORIES.has(category)) return null;
  return { name, quantity, unit, note, category };
}
function pTick(v: unknown): Tick | null {
  if (!isRec(v) || !isBool(v.checked) || !isBool(v.notFound)) return null;
  if (v.checkedBy !== null && !isId(v.checkedBy)) return null;
  return { checked: v.checked, checkedBy: v.checkedBy as Uid | null, notFound: v.notFound };
}
function pItem(v: unknown): ItemRec | null {
  if (!isRec(v) || !isId(v.id) || !isId(v.addedBy) || !isInt(v.createdAt) || !isBool(v.deleted)) return null;
  const content = pContent(v.content), contentAt = pStamp(v.contentAt), tick = pTick(v.tick), tickAt = pStamp(v.tickAt);
  const replacedAt = v.replacedAt === null ? null : pStamp(v.replacedAt);
  if (!content || !contentAt || !tick || !tickAt || (v.replacedAt !== null && !replacedAt)) return null;
  return { id: v.id, addedBy: v.addedBy, createdAt: v.createdAt, content, contentAt, replacedAt, tick, tickAt, deleted: v.deleted };
}
function pSnap(v: unknown): Snapshot | null {
  if (!isRec(v) || !isText(v.title, 1, 60) || !isInt(v.createdAt) || !isInt(v.sentAt)) return null;
  if (v.status !== 'sent' && v.status !== 'seen') return null;
  if (v.seenAt !== null && !isInt(v.seenAt)) return null;
  const titleAt = pStamp(v.titleAt);
  if (!titleAt || !Array.isArray(v.items) || v.items.length > MAX_SNAPSHOT_ITEMS) return null;
  const items: ItemRec[] = [];
  const ids = new Set<string>();
  for (const raw of v.items) {
    const it = pItem(raw);
    if (!it || ids.has(it.id)) return null;
    ids.add(it.id);
    items.push(it);
  }
  return { title: v.title, titleAt, status: v.status, createdAt: v.createdAt, sentAt: v.sentAt, seenAt: v.seenAt as number | null, items };
}

/** `raw` = { ...message.op, type: message.type, listId: message.listId }. Whitelists every field (no __proto__ / extra keys survive). */
export function parseOp(raw: unknown): Op | null {
  if (!isRec(raw) || typeof raw.type !== 'string' || !isId(raw.listId) || !isId(raw.owner) || !isInt(raw.at)) return null;
  const b: Base = { listId: raw.listId, owner: raw.owner, at: raw.at };
  switch (raw.type) {
    case 'list.send':
    case 'list.seen': {
      const snap = pSnap(raw.snap);
      return snap ? { ...b, type: raw.type, snap } : null;
    }
    case 'list.state': {
      const snap = pSnap(raw.snap);
      return snap && isBool(raw.want) ? { ...b, type: 'list.state', snap, want: raw.want } : null;
    }
    case 'list.rename':
      return isText(raw.title, 1, 60) ? { ...b, type: 'list.rename', title: raw.title } : null;
    case 'item.add': {
      const content = pContent(raw.content);
      return content && isId(raw.itemId) && isInt(raw.createdAt)
        ? { ...b, type: 'item.add', itemId: raw.itemId, createdAt: raw.createdAt, content } : null;
    }
    case 'item.edit': {
      const content = pContent(raw.content);
      return content && isId(raw.itemId) && isBool(raw.replaces)
        ? { ...b, type: 'item.edit', itemId: raw.itemId, content, replaces: raw.replaces } : null;
    }
    case 'item.del':
      return isId(raw.itemId) ? { ...b, type: 'item.del', itemId: raw.itemId } : null;
    case 'item.tick':
      return isId(raw.itemId) && isBool(raw.checked) ? { ...b, type: 'item.tick', itemId: raw.itemId, checked: raw.checked } : null;
    case 'item.notFound':
      return isId(raw.itemId) && isBool(raw.notFound)
        ? { ...b, type: 'item.notFound', itemId: raw.itemId, notFound: raw.notFound } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- validation helpers
type ListLike = Pick<ListRec, 'ownerId' | 'recipientId' | 'status'>;
const okAt = (at: number, maxAt: number) => Number.isSafeInteger(at) && at >= MIN_AT && at <= maxAt;
const okStamp = (s: Stamp, l: ListLike, maxAt: number) => okAt(s.at, maxAt) && isParticipant(l, s.by);

/** Validates every register in a snapshot against the list's participants and the clock bound. */
function checkSnap(s: Snapshot, l: ListLike, maxAt: number, mode: 'send' | 'any'): string | null {
  if (!okStamp(s.titleAt, l, maxAt) || s.titleAt.by !== l.ownerId) return 'snap-title';
  if (!okAt(s.sentAt, maxAt) || s.createdAt > maxAt) return 'snap-times';
  if (s.status === 'seen' ? s.seenAt === null || !okAt(s.seenAt, maxAt) : s.seenAt !== null) return 'snap-seen';
  for (const it of s.items) {
    if (!isParticipant(l, it.addedBy) || !okStamp(it.contentAt, l, maxAt) || !okStamp(it.tickAt, l, maxAt)) return 'snap-item';
    if (it.replacedAt && !okStamp(it.replacedAt, l, maxAt)) return 'snap-item';
    const t = it.tick;
    if (t.checked ? t.checkedBy !== it.tickAt.by || t.notFound : t.checkedBy !== null) return 'snap-tick';
    if (t.notFound && it.tickAt.by !== l.recipientId) return 'snap-notfound';   // only the recipient sets it
    if (mode === 'send') {
      // A draft is owner-only: everything in list.send must be the owner's.
      const o = l.ownerId;
      if (it.addedBy !== o || it.contentAt.by !== o || it.tickAt.by !== o || it.replacedAt || t.notFound) return 'send-item';
    }
  }
  return null;
}

// ---------------------------------------------------------------- result builders
const NOOP: ApplyResult = { kind: 'noop', reply: false };
const rej = (reason: string): ApplyResult => ({ kind: 'rejected', reason });
function applied(
  doc: ListDoc, o: { created?: boolean; listChanged?: boolean; changedItems?: string[]; reply?: boolean; event?: 'list.received' | 'list.seen' | null },
): ApplyResult {
  return {
    kind: 'applied', doc, created: o.created ?? false, listChanged: o.listChanged ?? false,
    changedItems: o.changedItems ?? [], reply: o.reply ?? false, event: o.event ?? null,
  };
}
function withItem(doc: ListDoc, it: ItemRec): ApplyResult {
  const items = new Map(doc.items);
  items.set(it.id, it);
  return applied({ list: doc.list, items }, { changedItems: [it.id] });
}
function setTick(doc: ListDoc, cur: ItemRec, v: Tick, at: Stamp): ApplyResult {
  if (!wins(at, tickKey(v), cur.tickAt, tickKey(cur.tick))) return NOOP;
  return withItem(doc, { ...cur, tick: v, tickAt: at });
}
function lwwTick(local: ItemRec, remote: ItemRec): Pick<ItemRec, 'tick' | 'tickAt'> {
  return wins(remote.tickAt, tickKey(remote.tick), local.tickAt, tickKey(local.tick))
    ? { tick: remote.tick, tickAt: remote.tickAt }
    : { tick: local.tick, tickAt: local.tickAt };
}
const sameItem = (a: ItemRec, b: ItemRec) =>
  a.deleted === b.deleted && contentKey(a.content) === contentKey(b.content) && cmpStamp(a.contentAt, b.contentAt) === 0
  && tickKey(a.tick) === tickKey(b.tick) && cmpStamp(a.tickAt, b.tickAt) === 0
  && (a.replacedAt === b.replacedAt || (!!a.replacedAt && !!b.replacedAt && cmpStamp(a.replacedAt, b.replacedAt) === 0));
const sameImmutable = (a: ItemRec, b: ItemRec) => a.addedBy === b.addedBy && a.createdAt === b.createdAt;

/**
 * Seen is the end of the content phase. The recipient's snapshot is THE content: it replaces title,
 * content, replacedAt and tombstones wholesale (incl. un-deleting an item the owner deleted after the
 * recipient's seen, and deleting items the recipient never accepted). Tick registers still merge by LWW.
 */
function adoptFrozen(doc: ListDoc, s: Snapshot, seenAt: number, event: 'list.seen' | null, reply: boolean): ApplyResult {
  const remote = new Map(s.items.map((i) => [i.id, i] as const));
  const items = new Map<string, ItemRec>();
  const changed: string[] = [];
  for (const [id, cur] of doc.items) {
    const r = remote.get(id);
    let next: ItemRec;
    if (!r) next = cur.deleted ? cur : { ...cur, deleted: true };
    else if (!sameImmutable(cur, r)) return rej('snap-immutable-mismatch');
    else next = { ...cur, content: r.content, contentAt: r.contentAt, replacedAt: r.replacedAt, deleted: r.deleted, ...lwwTick(cur, r) };
    items.set(id, next);
    if (!sameItem(next, cur)) changed.push(id);
  }
  for (const r of s.items) if (!doc.items.has(r.id)) { items.set(r.id, r); changed.push(r.id); }
  const L = doc.list;
  const listChanged = L.status !== 'seen' || L.seenAt !== seenAt || L.title !== s.title || cmpStamp(L.titleAt, s.titleAt) !== 0;
  if (!listChanged && changed.length === 0) return { kind: 'noop', reply };
  const list: ListRec = { ...L, status: 'seen', seenAt, title: s.title, titleAt: s.titleAt };
  return applied({ list, items }, { listChanged, changedItems: changed, event, reply });
}

/** Both sides still 'sent': a join (union of items, LWW per register, max replacedAt, delete wins). */
function joinOpen(doc: ListDoc, s: Snapshot, reply: boolean): ApplyResult {
  const items = new Map(doc.items);
  const changed: string[] = [];
  for (const r of s.items) {
    const cur = items.get(r.id);
    if (!cur) { items.set(r.id, r); changed.push(r.id); continue; }
    if (!sameImmutable(cur, r)) return rej('id-collision');
    let next = cur;
    if (wins(r.contentAt, contentKey(r.content), cur.contentAt, contentKey(cur.content))) next = { ...next, content: r.content, contentAt: r.contentAt };
    const ra = maxStamp(cur.replacedAt, r.replacedAt);
    if (ra !== cur.replacedAt) next = { ...next, replacedAt: ra };
    if (r.deleted && !cur.deleted) next = { ...next, deleted: true };
    next = { ...next, ...lwwTick(next, r) };
    if (!sameItem(next, cur)) { items.set(r.id, next); changed.push(r.id); }
  }
  const L = doc.list;
  const titleWins = wins(s.titleAt, s.title, L.titleAt, L.title);
  const list = titleWins ? { ...L, title: s.title, titleAt: s.titleAt } : L;
  if (!titleWins && changed.length === 0) return { kind: 'noop', reply };
  return applied({ list, items }, { listChanged: titleWins, changedItems: changed, reply });
}

/** Content frozen here (seen) or there: only tick registers merge. */
function joinTicks(doc: ListDoc, s: Snapshot, reply: boolean): ApplyResult {
  const items = new Map(doc.items);
  const changed: string[] = [];
  for (const r of s.items) {
    const cur = items.get(r.id);
    if (!cur || !sameImmutable(cur, r)) continue;   // content phase is over: never add items now
    const t = lwwTick(cur, r);
    if (t.tickAt !== cur.tickAt) { items.set(r.id, { ...cur, ...t }); changed.push(r.id); }
  }
  if (changed.length === 0) return { kind: 'noop', reply };
  return applied({ list: doc.list, items }, { changedItems: changed, reply });
}

// ---------------------------------------------------------------- list creation on the receiver
function create(op: Extract<Op, { type: 'list.send' | 'list.state' }>, ctx: ApplyCtx, maxAt: number): ApplyResult {
  const by = ctx.from;
  let ownerId: Uid, recipientId: Uid;
  if (op.owner === by) { ownerId = by; recipientId = ctx.me; }                       // owner → recipient
  else if (op.type === 'list.state' && op.owner === ctx.me && ctx.restoring) { ownerId = ctx.me; recipientId = by; } // restore my own list
  else return op.type === 'list.state' ? NOOP : rej('send-not-from-owner');
  const ownerName = ctx.names.get(ownerId), recipientName = ctx.names.get(recipientId);
  if (!ownerName || !recipientName) return rej('not-a-member');
  const s = op.snap;
  const shell = { ownerId, recipientId, status: s.status };
  if (op.type === 'list.send' && (s.status !== 'sent' || s.sentAt !== op.at)) return rej('bad-send');
  // Only the recipient decides "seen"; an owner may hand a seen list only to a recipient that is restoring.
  if (s.status === 'seen' && ownerId === by && !ctx.restoring) return rej('seen-not-from-recipient');
  const err = checkSnap(s, shell, maxAt, op.type === 'list.send' ? 'send' : 'any');
  if (err) return rej(err);
  const list: ListRec = {
    id: op.listId, ownerId, ownerName, recipientId, recipientName, status: s.status,
    title: s.title, titleAt: s.titleAt, createdAt: s.createdAt, sentAt: s.sentAt, seenAt: s.seenAt,
  };
  const items = new Map(s.items.map((i) => [i.id, i] as const));
  return applied({ list, items }, {
    created: true, listChanged: true, changedItems: [...items.keys()],
    event: op.type === 'list.send' ? 'list.received' : null,
    reply: op.type === 'list.state' && op.want,
  });
}

// ---------------------------------------------------------------- the one apply()
/**
 * @param doc  the list addressed by listKey(op.owner, op.listId), or null if this phone does not have it.
 *             The caller MUST look it up by that composite key — never by listId alone.
 */
export function applyOp(doc: ListDoc | null, op: Op, ctx: ApplyCtx): ApplyResult {
  const by = ctx.from;
  const local = by === ctx.me;
  if (!local) {
    if (ctx.to !== ctx.me) return rej('not-for-me');
    if (op.owner !== by && op.owner !== ctx.me) return rej('owner-not-a-party');   // can't touch third-party lists
  }
  const maxAt = ctx.serverAt === null ? Number.MAX_SAFE_INTEGER - 1 : ctx.serverAt + MAX_FUTURE_MS;
  if (!okAt(op.at, maxAt)) return rej('clock');
  if (!doc) {
    if (local) return rej('unknown-list');
    if (op.type === 'list.send' || op.type === 'list.state') return create(op, ctx, maxAt);
    return { kind: 'defer' };
  }
  const L = doc.list;
  if (L.id !== op.listId || L.ownerId !== op.owner) return rej('wrong-list');      // caller bug guard
  if (!isParticipant(L, by)) return rej('not-participant');
  if (!local && L.status === 'draft') return rej('draft');                         // drafts never sync
  const stamp: Stamp = { at: op.at, by };

  switch (op.type) {
    case 'list.send': {
      if (!local) return NOOP;   // re-delivery never touches an existing list (no resurrection, no reset)
      const to = ctx.to;
      if (!canSend(L, by) || to === by || !ctx.names.has(to)) return rej('cannot-send');
      const list: ListRec = { ...L, status: 'sent', recipientId: to, recipientName: ctx.names.get(to)!, sentAt: op.at };
      return applied({ list, items: doc.items }, { listChanged: true });
    }
    case 'list.rename': {
      if (!canRenameList(L, by)) return rej('cannot-rename');
      if (!wins(stamp, op.title, L.titleAt, L.title)) return NOOP;
      return applied({ list: { ...L, title: op.title, titleAt: stamp }, items: doc.items }, { listChanged: true });
    }
    case 'list.seen': {
      if (L.status === 'seen') return NOOP;                                         // duplicate
      if (!canMarkSeen(L, by)) return rej('cannot-mark-seen');
      const s = op.snap;
      if (s.status !== 'seen' || s.seenAt !== op.at) return rej('bad-seen');
      const err = checkSnap(s, L, maxAt, 'any');
      if (err) return rej(err);
      return adoptFrozen(doc, s, op.at, local ? null : 'list.seen', false);
    }
    case 'list.state': {
      if (L.status === 'draft') return rej('draft');
      const s = op.snap;
      const err = checkSnap(s, L, maxAt, 'any');
      if (err) return rej(err);
      const behind = s.status === 'sent' && L.status === 'seen';
      const reply = op.want || behind;
      if (L.status === 'sent' && s.status === 'seen') {
        // Only the recipient decides "seen". The owner may relay it only to a recipient that is restoring.
        if (by === L.recipientId || ctx.restoring) return adoptFrozen(doc, s, s.seenAt!, null, reply);
        return joinTicks(doc, s, reply);
      }
      if (L.status === 'sent') return joinOpen(doc, s, reply);
      // Here seen. If both seen and the sender is the recipient, its frozen content is authoritative (repairs any mismatch).
      if (s.status === 'seen' && by === L.recipientId) return adoptFrozen(doc, s, s.seenAt!, null, reply);
      return joinTicks(doc, s, reply);
    }
    case 'item.add': {
      if (!canEditItems(L, by)) return rej('locked');
      const cur = doc.items.get(op.itemId);
      if (cur) return cur.addedBy === by && cur.createdAt === op.createdAt ? NOOP : rej('id-collision');
      return withItem(doc, {
        id: op.itemId, addedBy: by, createdAt: op.createdAt,
        content: op.content, contentAt: stamp, replacedAt: null,
        tick: { checked: false, checkedBy: null, notFound: false }, tickAt: stamp, deleted: false,
      });
    }
    case 'item.edit': {
      if (!canEditItems(L, by)) return rej('locked');
      const cur = doc.items.get(op.itemId);
      if (!cur) return rej('unknown-item');
      if (cur.deleted) return NOOP;                                                 // delete wins
      let next = cur;
      if (wins(stamp, contentKey(op.content), cur.contentAt, contentKey(cur.content))) next = { ...next, content: op.content, contentAt: stamp };
      if (op.replaces) {
        const r = maxStamp(cur.replacedAt, stamp);
        if (r !== cur.replacedAt) next = { ...next, replacedAt: r };
      }
      return next === cur ? NOOP : withItem(doc, next);
    }
    case 'item.del': {
      if (!canEditItems(L, by)) return rej('locked');
      const cur = doc.items.get(op.itemId);
      if (!cur) return rej('unknown-item');
      return cur.deleted ? NOOP : withItem(doc, { ...cur, deleted: true });
    }
    case 'item.tick': {
      if (!canCheckItems(L, by)) return rej('not-participant');
      const cur = doc.items.get(op.itemId);
      if (!cur) return rej('unknown-item');
      // Keep merging the register even on a tombstone: the seen snapshot may un-delete the item.
      return setTick(doc, cur, { checked: op.checked, checkedBy: op.checked ? by : null, notFound: false }, stamp);
    }
    case 'item.notFound': {
      if (!canMarkNotFound(L, by)) return rej('not-recipient');
      const cur = doc.items.get(op.itemId);
      if (!cur) return rej('unknown-item');
      return setTick(doc, cur, { checked: false, checkedBy: null, notFound: op.notFound }, stamp);
    }
  }
}

// ---------------------------------------------------------------- op builders for the local side
export function snapshotOf(doc: ListDoc): Snapshot {
  const L = doc.list;
  return {
    title: L.title, titleAt: L.titleAt, status: L.status === 'seen' ? 'seen' : 'sent',
    createdAt: L.createdAt, sentAt: L.sentAt ?? 0, seenAt: L.seenAt, items: [...doc.items.values()],
  };
}
/** Owner: draft → sent. Live items only (drafts never synced, so their tombstones are not needed); every register is the owner's. */
export function makeSendOp(doc: ListDoc, at: number): Op {
  const L = doc.list;
  const items = [...doc.items.values()].filter((i) => !i.deleted);
  return {
    type: 'list.send', listId: L.id, owner: L.ownerId, at,
    snap: { title: L.title, titleAt: L.titleAt, status: 'sent', createdAt: L.createdAt, sentAt: at, seenAt: null, items },
  };
}
export function makeSeenOp(doc: ListDoc, at: number): Op {
  const s = snapshotOf(doc);
  return { type: 'list.seen', listId: doc.list.id, owner: doc.list.ownerId, at, snap: { ...s, status: 'seen', seenAt: at } };
}
export function makeStateOp(doc: ListDoc, at: number, want: boolean): Op {
  return { type: 'list.state', listId: doc.list.id, owner: doc.list.ownerId, at, snap: snapshotOf(doc), want };
}
