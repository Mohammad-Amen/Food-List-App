// Single source of truth for who may do what to a list.
//
// Lists live on each phone; Firestore only relays changes between the two people.
// So the split is:
//   - firestore.rules enforces identity, membership, delivery and expiry of relay messages;
//   - this file enforces the list/item rules below, on BOTH phones: before a change is
//     sent (sync/applyOp.ts, local side) and again when it is received (remote side).
// Keep the two files' header comments in step when either changes.
//
//   draft → only the owner can edit items (drafts never leave the owner's phone).
//   sent  → owner AND recipient can add / edit / delete items.
//   seen  → nobody can add / edit / delete items; both can still tick items off.
//   "not found" → only the recipient, while sent or seen. Ticking an item clears it.
//
// Only the recipient can move a list from "sent" to "seen", and it can't be undone.

import type { ShoppingList } from './types';

type ListLike = Pick<ShoppingList, 'ownerId' | 'recipientId' | 'status'>;

export function isParticipant(list: ListLike, uid: string): boolean {
  return list.ownerId === uid || (list.recipientId !== null && list.recipientId === uid);
}

/** Add, edit or delete items. */
export function canEditItems(list: ListLike, uid: string): boolean {
  if (list.status === 'draft') return list.ownerId === uid;
  if (list.status === 'sent') return isParticipant(list, uid);
  return false;
}

/** Tick / untick an item as bought. */
export function canCheckItems(list: ListLike, uid: string): boolean {
  return isParticipant(list, uid);
}

export function canRenameList(list: ListLike, uid: string): boolean {
  return list.ownerId === uid && list.status !== 'seen';
}

export function canSend(list: ListLike, uid: string): boolean {
  return list.ownerId === uid && list.status === 'draft';
}

export function canMarkSeen(list: ListLike, uid: string): boolean {
  return list.status === 'sent' && list.recipientId === uid;
}

export function canDeleteList(list: ListLike, uid: string): boolean {
  return list.ownerId === uid && list.status === 'draft';
}

/** Mark / unmark an item as "not found". */
export function canMarkNotFound(list: ListLike, uid: string): boolean {
  return (list.status === 'sent' || list.status === 'seen') && list.recipientId === uid;
}

/** Id of the membership doc between two users. Plain `<` on purpose: firestore.rules compares the same way. */
export function pairId(a: string, b: string): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}
