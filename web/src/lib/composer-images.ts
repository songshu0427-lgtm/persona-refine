// Unsent image attachments kept per conversation draftKey in tab memory (matching composer-files.ts),
// so switching away from a conversation and coming back keeps pasted/picked/edited images instead of dropping them.
import { useSyncExternalStore } from "react";
import { credentialOwner, onCredentialChange } from "./api";
import { releaseAttachments } from "./attachments";
import { conversationDeletionScope, conversationKeyDeleted, onConversationDeleted } from "./conversation-deleted";
import type { EditedImage } from "./image-edit";

export interface ComposerImage {
  id: string;
  name: string;
  mime: string;
  data: string; // base64
  url: string; // object URL for the preview
  /** Set once the picture has been through the image editor: its source, edits and history (lib/image-edit.ts), so
   *  its tile opens it where the editor stopped; freed with the picture (releaseAttachments). */
  edited?: EditedImage;
}

const MAX_DRAFT_CHATS = 20;
const EMPTY: ComposerImage[] = [];
const lists = new Map<string, ComposerImage[]>();
const owners = new Map<string, string>();
const listeners = new Set<() => void>();

const currentOwner = () => JSON.stringify([typeof localStorage === "undefined" ? "" : credentialOwner(), conversationDeletionScope()]);
const emit = () => listeners.forEach((l) => l());

function evictOverflow() {
  while (lists.size > MAX_DRAFT_CHATS) {
    const oldestKey = lists.keys().next().value!;
    const evicted = lists.get(oldestKey);
    lists.delete(oldestKey);
    owners.delete(oldestKey);
    if (evicted?.length) releaseAttachments(evicted);
  }
}

export function getComposerImages(key: string): ComposerImage[] {
  return !conversationKeyDeleted(key) && owners.get(key) === currentOwner() ? lists.get(key) ?? EMPTY : EMPTY;
}

export function useComposerImages(key: string): ComposerImage[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => getComposerImages(key),
    () => getComposerImages(key),
  );
}

/** Replace the unsent image list for `key` without releasing URLs (callers release removed/sent attachments). */
export function setComposerImages(key: string, next: ComposerImage[]): void {
  if (conversationKeyDeleted(key) || !next.length) {
    lists.delete(key);
    owners.delete(key);
    emit();
    return;
  }
  lists.delete(key); // refresh LRU order
  lists.set(key, next);
  owners.set(key, currentOwner());
  evictOverflow();
  emit();
}

/** Drop and release every unsent image kept for `key`. */
export function clearComposerImages(key: string): void {
  const had = lists.get(key);
  lists.delete(key);
  owners.delete(key);
  if (had?.length) releaseAttachments(had);
  emit();
}

export function clearAllComposerImages(): void {
  for (const list of lists.values()) releaseAttachments(list);
  lists.clear();
  owners.clear();
  emit();
}

onConversationDeleted((mid, sid) => clearComposerImages(`${mid}/${sid}`));
onCredentialChange(() => clearAllComposerImages());
