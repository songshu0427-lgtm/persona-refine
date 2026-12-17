import { conversationDeleted, conversationKeyDeleted, onConversationDeleted } from "./conversation-deleted";
// Messages other pages send for a conversation ("Ask Persona" from "Knowledge", "Hand to AI" from the inbox, a new Persona conversation):
// the page moves to the conversation at once and the message shows there as a sending bubble until the transcript has
// it, as the app's outbox does (AppModel.sendNow / askPersona). A failed one stays with the reason, "Retry" and "Delete",
// where it was sent (placeFailed). The conversation's own composer keeps its local sending bubbles (ChatView); one of
// those that fails comes here (keepFailed), so its words stay in the chat and not in the box, as in the apps (#1122).
import { t } from "../i18n";
import { api, ApiError, credentialOwner, errorText, getToken, onCredentialChange, sessionPath } from "./api";
import { pickedLauncher, pickedModel, conversationKey } from "./assistant-chat";
import { showLauncherNote, startConversation } from "./assistant-start";
import { removeStoredValue, storedValue, storeValue } from "./compatibility";
import { uuid } from "./format";
import { conversationPage } from "./conversation-page";
import { navigate } from "./router";
import { getState, refreshAssistant, setOutbox } from "./store";
import { chosenManager, noteConversation, otherManager } from "./manager-choice";
import { apiOp, isTransient, OP_OFFLINE_MS, OP_RETRY_MS } from "./ops";
import { CLOCK_SLACK_MS, echoed, isEcho, type Seen, type Sent } from "./echo";
import { parseUserText, type ChatLine, type UserMessage } from "./turns";
import type { Item } from "./types";
import { beginMessageSend, settleMessageEcho } from "./message-send";
import { assertDelivered, isKept, showKept, type KeptReply } from "./undelivered";
import type { ClientOperation } from "./outbox-receipt";

export interface OutboxImage {
  mime: string;
  data: string;
}

export interface OutboxEntry {
  /** The client_msg_id: a retry sends the same one, so the hub takes it once. */
  id: string;
  /** It went in another way (the prompt that started a conversation), not with `id`: only its words find it. */
  wordsOnly?: boolean;
  text: string;
  images: OutboxImage[];
  /** Only the count survives reloads; missing originals must never be retried as an empty attachment. */
  imageCount?: number;
  at: number;
  /** Acceptance time, separate from the send time used to match an untagged copy. */
  acceptedAt?: number;
  /** The node accepted it into its queue, not into the running turn. Only an echo settles it. */
  queued?: boolean;
  /** Only this unresolved message's boundary is persisted; never an ever-growing history-wide claim log. */
  echoExcluded?: string[];
  queueReceipt?: { state: "queued" | "delivered" | "failed" | "cancelled" | "unknown"; at?: string; echoLine?: string };
  /** sent: the hub has it (or it started the conversation); the bubble waits for the transcript. */
  state: "sending" | "sent" | "failed";
  error?: string;
  /** The code its failed send was refused with (dialog_open: a dialog had the terminal, #7343). Kept across a reload
   *  (keepOutgoing); cleared once it is sent, retried or settled by a Check. */
  code?: string;
  /** The computer's input box holds text (input_draft): what "Clear and send" clears, when it can. */
  clearable?: string;
  /** The hub keeps this id's definite answer, so an ordinary Retry is another operation. */
  newId?: boolean;
  /** Its send ended with delivered "unknown" (no answer in the hub's time, the link dropped while it went): Check reads
   *  the same operation and refreshes the transcript, never another message POST. A reliable copy shows it as sent. */
  inDoubt?: boolean;
  /** Brought back after a reload: even an unconfirmed send can settle by the transcript's words. */
  restored?: boolean;
  launcher?: string;
  model?: string;
}

export function outboxKey(mid: string, sid: string) {
  return conversationKey(mid, sid);
}

/** The bubble an entry shows as: contexts as quote cards, the images, like the transcript will. */
export function outboxMessage(e: OutboxEntry): UserMessage {
  return {
    id: `outbox:${e.id}`,
    ...parseUserText([e.text, missingOutboxImages(e) ? t("chat-outboxbubbles.images_not_kept", { count: e.imageCount! }) : ""].filter(Boolean).join("\n\n")),
    images: e.images.map((image, i): Item => ({ id: `outbox:${e.id}#${i}`, seq: 0, role: "user", kind: "image", image })),
  };
}

type Described = Pick<OutboxEntry, "text" | "images" | "at"> & Partial<Pick<OutboxEntry, "id" | "wordsOnly" | "echoExcluded">>;

const seenAs = (e: Described & Partial<Pick<OutboxEntry, "inDoubt">>): Sent => ({
  id: e.wordsOnly ? undefined : e.id, text: parseUserText(e.text).text, images: e.images, at: e.at, inDoubt: e.inDoubt,
  excluded: e.echoExcluded,
});

/** The transcript has this message: one of its latest user messages, or an item the hub tied to it, is its copy (lib/echo.ts). */
export function arrived(e: Described, users: Seen[]): boolean {
  return users.some((u) => isEcho(seenAs(e), u));
}

export const missingOutboxImages = (e: OutboxEntry) => (e.imageCount ?? 0) > e.images.length;

// A held desktop send may share its words with later native input. Only its exact tag or queue echo proof settles it.
const canMatchWords = (e: OutboxEntry) => !e.queueReceipt && (e.state !== "failed" || (!e.newId && (e.restored || e.inDoubt)));

/** What stays once the transcript moved: arrived ones go (one copy each); sending and
 *  failed stay, but a failed one the hub tied a copy to went in after all (delivered unknown, #1121): the copy is it.
 *  One whose send ended in doubt is found by its words too: the hub's tie can come late or not at all (a node slow to
 *  answer wrote the message after the hub stopped waiting), and a failed bubble over a message that went in had the
 *  owner send it again. A refusal (nothing went in) is never settled by words alone.
 *  `users`: the latest user messages and the items the hub tied to a message (taggedSeen). `claimed`: the ones that
 *  already answered one, kept across calls. A definite new-id failure never settles by words alone: its Retry must stay. */
export function settle(list: OutboxEntry[], users: Seen[], _now: number, claimed = new Set<string>()): OutboxEntry[] {
  const shown = echoed(list.filter(canMatchWords), users, seenAs, claimed);
  const tied = new Set(users.flatMap((u) => u.client_msg_id ?? []));
  return list.filter((e) => !shown.has(e) && !(!e.wordsOnly && tied.has(e.id)));
}

// When this page wrote the messages it sent, by client_msg_id: a failed message goes before the first one written
// after it (placeFailed), by this clock rather than the computer's.
const written = new Map<string, number>();

/** A message this page sends now (ChatView's own, or an outbox entry): its time, for placeFailed. */
export function noteWritten(id: string, at: number) {
  if (written.size >= 500) written.delete(written.keys().next().value!);
  written.set(id, at);
}

/** When a line was written, for placeFailed: an exchange's message (this page's time for one sent from here; else the
 *  computer's, two minutes' slack for its clock, so a near tie leaves the failed message below); none for other lines. */
function lineWritten(line: ChatLine): number | undefined {
  if (line.kind === "supervision") return line.lines.map(lineWritten).find((at) => at !== undefined);
  if (line.kind !== "segment" || !line.seg.user) return undefined;
  const mine = line.seg.user.client_msg_id ? written.get(line.seg.user.client_msg_id) : undefined;
  if (mine !== undefined) return mine;
  const ts = Date.parse(line.seg.user.ts ?? "");
  return Number.isNaN(ts) ? undefined : ts - 120_000;
}

/** Where failed messages go (#1122, ChatLines.placeFailed in the apps): one written before a message sent after it goes
 *  right before the first such message's exchange, so the chat reads in the order things were written. One with nothing
 *  after it, and every message still on its way, stay at the end (`rest`), in the order they were written. `before`: by
 *  the id of the line each goes before. */
export function placeFailed(lines: ChatLine[], list: OutboxEntry[]): { before: Map<string, OutboxEntry[]>; rest: OutboxEntry[] } {
  const ordered = [...list].sort((a, b) => a.at - b.at);
  const before = new Map<string, OutboxEntry[]>();
  if (!ordered.some((e) => e.state === "failed")) return { before, rest: ordered };
  const after = lines.flatMap((line) => {
    const at = lineWritten(line);
    return at === undefined ? [] : [{ id: line.id, at }];
  });
  const rest: OutboxEntry[] = [];
  for (const e of ordered) {
    const next = e.state === "failed" ? after.find((l) => l.at > e.at) : undefined;
    if (next) before.set(next.id, [...(before.get(next.id) ?? []), e]);
    else rest.push(e);
  }
  return { before, rest };
}

/** An uncertain send whose computer said where it is (a Claude session outside Persona's terminals, through its peer
 *  inbox): its own words, not only "not sure it arrived", so the owner knows what to do (approve it on the computer). */
const IN_DOUBT_REASONS: Record<string, string> = {
  peer_held: "lib-outbox.held_on_computer", // a bypass permissions session holds it for approval at the computer
  peer_unconfirmed: "lib-outbox.peer_unconfirmed", // handed over, not taken: held there, or dropped as a repeat
};

/** The code's own words for an uncertain send, when it has some. */
function inDoubtReason(code: unknown): string | undefined {
  const key = typeof code === "string" ? IN_DOUBT_REASONS[code] : undefined;
  return key ? t(key) : undefined;
}

/** Why it didn't go, in words. */
export function failureText(e: unknown): string {
  if (e instanceof ApiError && e.code === "input_draft") return t("lib-outbox.input_draft");
  if (e instanceof ApiError && e.code === "dialog_open") return t("lib-outbox.dialog_open");
  if (e instanceof ApiError && e.body.delivered === "unknown") return inDoubtReason(e.code) ?? t("lib-outbox.delivery_unknown");
  return errorText(e);
}

/** What a kept entry's bubble says: an uncertain one in the page's current language from its code (one kept from
 *  before a reload, or from a page that only had the generic words), else the words it failed with. */
export function entryReason(e: Pick<OutboxEntry, "error" | "code" | "inDoubt">): string {
  return (e.inDoubt ? inDoubtReason(e.code) : undefined) ?? e.error ?? "";
}

/** Held for approval on the computer (peer_held): not a failure, the owner's step there is what is left. */
export function heldOnComputer(e: Pick<OutboxEntry, "code" | "inDoubt">): boolean {
  return Boolean(e.inDoubt) && e.code === "peer_held";
}

// ── the store's side ────────────────────────────────────

function list(key: string): OutboxEntry[] {
  return getState().outbox[key] ?? [];
}

/** Keep messages until their transcript copy arrives or the user deletes them. */
function write(key: string, next: OutboxEntry[]) {
  if (conversationKeyDeleted(key)) return;
  const before = list(key);
  setOutbox(key, next);
  for (const e of before) if (!next.some((x) => x.id === e.id)) forgetOutgoing(key, e.id);
  for (const e of next) {
    const previous = before.find((x) => x.id === e.id);
    if (previous === e) continue; // another tab may already have settled this entry
    if (e.state === "sent" && previous) {
      acceptOutgoing(key, e.id, e.acceptedAt ?? e.at, e.queued, e.queueReceipt);
    }
    else keepOutgoing(key, e);
  }
}

function update(key: string, id: string, patch: Partial<OutboxEntry>) {
  write(key, list(key).map((e) => (e.id === id ? { ...e, ...patch } : e)));
}

/** Apply a read-only queue lookup only while the exact local entry is still current; echo and retry always win. */
export function updateQueueReceipt(mid: string, sid: string, before: OutboxEntry, patch: Partial<OutboxEntry>) {
  const key = outboxKey(mid, sid);
  if (list(key).find((e) => e.id === before.id) !== before) return;
  update(key, before.id, patch);
}

/** Replace one local entry. Accepted desktop queues and failed sends share this persistence path, so receipt
 *  lookups and failure recovery both reach the currently mounted composer. */
export function keepQueued(mid: string, sid: string, entry: OutboxEntry) {
  const key = outboxKey(mid, sid);
  write(key, [...list(key).filter((e) => e.id !== entry.id), entry]);
}

const visibleUsers = new Map<string, string[]>();
const boundaries = new Map<string, string[]>();
export const outgoingEchoBoundary = (mid: string, sid: string) => visibleUsers.get(outboxKey(mid, sid)) ?? [];
const boundaryKey = (key: string, id: string) => JSON.stringify([key, id]);
function boundary(key: string, id: string, ids: readonly string[] = []): string[] {
  return [...new Set([...(boundaries.get(boundaryKey(key, id)) ?? []), ...ids])];
}
function excludeEchoes(key: string, id: string, ids: string[]) {
  boundaries.set(boundaryKey(key, id), ids);
  try {
    const saved = storedValue(keptKey(key, id));
    if (saved !== null) storeValue(keptKey(key, id), JSON.stringify({ ...JSON.parse(saved), echoExcluded: ids }));
  } catch { /* The active message still has its in-memory boundary. */ }
}

/** A fresh page for the tests: which transcript lines answered a sent message is kept for as long as the page runs
 *  (one answers no later message with the same words), so cases with the same chat and line ids start without it. */
export function resetOutboxClaimsForTests() {
  boundaries.clear();
  visibleUsers.clear();
}

export interface SettleOutboxOptions {
  /** Older transcript pages exist before `items[0]` (only set after a live firstRead). */
  hasMore?: boolean;
  /** Session is actively running (or unknown yet) and may still hold an internally queued follow-up. */
  working?: boolean;
}

/** Reconcile composer and restored bubbles together: exact ties first, then oldest matching words, one echo once.
 *  Claims survive navigation/reload so the same untagged history cannot swallow the next identical send. */
export function settleOutbox(
  mid: string,
  sid: string,
  users: Seen[],
  pending: Sent[] = [],
  items: Item[] = [],
  opts: SettleOutboxOptions = {},
): Set<string> {
  const key = outboxKey(mid, sid);
  const before = list(key);
  // Keep only the currently visible page for a bounded number of chats, even when there is no local send yet.
  visibleUsers.delete(key);
  visibleUsers.set(key, users.flatMap((u) => u.id ?? []));
  if (visibleUsers.size > 128) visibleUsers.delete(visibleUsers.keys().next().value!);
  const dropped = new Set<string>();
  if (!before.length && !pending.length) return dropped;
  const claimed = new Set<string>();
  // A desktop batch has one user item but several send IDs. Its line hint is evidence only with the real item here.
  for (const e of before) {
    const line = e.queueReceipt?.echoLine;
    if (!line) continue;
    const excluded = boundary(key, e.id, e.echoExcluded);
    for (const it of items) {
      if (it.role === "user" && (it.kind === "text" || it.kind === "image") && !it.queued &&
        !excluded.includes(it.id) && it.id.split("#")[0] === line) {
        dropped.add(e.id);
        claimed.add(it.id);
      }
    }
  }
  const candidates = before.filter(canMatchWords).map((e) => ({ id: e.id, sent: seenAs(e) }));
  for (const p of pending) if (!before.some((e) => e.id === p.id)) candidates.push({ id: p.id!, sent: p });
  for (const e of candidates) e.sent = { ...e.sent, excluded: boundary(key, e.id, e.sent.excluded) };
  // Queue entries already handled above are excluded by canMatchWords and the pending-ID boundary.
  for (const match of echoed(candidates, users, (e) => e.sent, claimed)) dropped.add(match.id);
  // A tied copy also settles a definite failure; untagged words never do.
  for (const e of before) if (!e.wordsOnly && users.some((u) => u.client_msg_id === e.id)) dropped.add(e.id);
  // Paged-past horizon: an already-accepted, non-queued bubble whose acceptance predates the entire loaded tail page
  // (older pages exist above items[0], and either the session is idle/done or a newer user turn already ran after it)
  // has already landed in earlier history and scrolled out of this tail window.
  if (opts.hasMore && items.length) {
    let earliestItemTs = Infinity;
    for (const it of items) {
      const ts = it.ts ? Date.parse(it.ts) : NaN;
      if (!Number.isNaN(ts) && ts < earliestItemTs) earliestItemTs = ts;
    }
    if (Number.isFinite(earliestItemTs)) {
      let latestUserTs = -Infinity;
      for (const u of users) {
        if (u.injected || u.source || u.from) continue;
        const ts = u.ts ? Date.parse(u.ts) : NaN;
        if (!Number.isNaN(ts) && ts > latestUserTs) latestUserTs = ts;
      }
      for (const e of before) {
        if (dropped.has(e.id) || e.state !== "sent" || e.queued || e.queueReceipt) continue;
        const sentAt = e.acceptedAt ?? e.at;
        if (earliestItemTs > sentAt + CLOCK_SLACK_MS && (!opts.working || latestUserTs > sentAt + CLOCK_SLACK_MS)) {
          dropped.add(e.id);
        }
      }
    }
  }
  // An echo can only consume one ordinary message. Carry that exclusion on remaining messages through reloads.
  if (claimed.size) for (const e of candidates) if (!dropped.has(e.id)) excludeEchoes(key, e.id, [...e.sent.excluded!, ...claimed]);
  for (const id of dropped) { forgetOutgoing(key, id); settleMessageEcho(mid, sid, id); }
  const after = before.filter((e) => !dropped.has(e.id));
  if (after.length !== before.length) write(key, after);
  return dropped;
}

/** A failed entry's fields for the error its send ended with. */
function failedWith(err: unknown): Pick<OutboxEntry, "state" | "error" | "code" | "clearable" | "newId" | "inDoubt"> {
  const known = err instanceof ApiError ? err : undefined;
  const inDoubt = known?.body.delivered === "unknown";
  return {
    // the hub stopped waiting (delivered "unknown"): it may have gone in, and its copy in the transcript settles it (settle)
    inDoubt,
    state: "failed",
    error: failureText(err),
    code: known?.code,
    clearable: known?.code === "input_draft" && typeof known.body.clearable === "string" ? known.body.clearable : undefined,
    // A definite answer stays on this id, so its ordinary Retry is another operation. An uncertain send has no Retry:
    // Check queries the original operation instead (a network gap with no answer still retries with the same id).
    newId: !inDoubt && !isTransient(err),
  };
}

/** A message this conversation's own composer sent that did not go (ChatView): from now on a failed bubble here, with
 *  why, "Retry" and "Delete", where it was sent; the box stays empty (#1122). */
export function keepFailed(mid: string, sid: string, sent: Pick<OutboxEntry, "id" | "text" | "images" | "at" | "launcher" | "model">, err: unknown) {
  keepQueued(mid, sid, { ...sent, ...failedWith(err) });
}

// ── one conversation's sends, in order ──────────────────

const sendTurns = new Map<string, Promise<void>>();
/** As long as a send can honestly take (a gap waited out, a session resuming): a POST still open after this hung (a send
 *  has no fetch timeout), and the later ones stop waiting for it. */
const SEND_TURN_MAX_MS = OP_OFFLINE_MS + OP_RETRY_MS;

/** Runs `post` once the conversation's earlier sends have settled, however they ended: two POSTs in flight can reach the
 *  hub in either order. With none before it, it starts at once. */
export function inSendOrder<T>(key: string, post: () => Promise<T>): Promise<T> {
  const before = sendTurns.get(key);
  const turn = before ? Promise.race([before, new Promise<void>((done) => setTimeout(done, SEND_TURN_MAX_MS))]).then(post) : post();
  const settled = turn.then(() => {}, () => {});
  sendTurns.set(key, settled);
  void settled.then(() => {
    if (sendTurns.get(key) === settled) sendTurns.delete(key);
  });
  return turn;
}

// ── kept across reloads ─────────────────────────────────

const KEPT_PREFIX = "outbox-msg:";
const keptKey = (key: string, id: string) => `${KEPT_PREFIX}${key}/${id}`;
const MAX_KEPT_IMAGES = 64;
const keptImages = new Map<string, OutboxImage[]>();
function keepImages(k: string, images: readonly OutboxImage[]) {
  keptImages.delete(k);
  if (!images.length) return;
  keptImages.set(k, [...images]);
  while (keptImages.size > MAX_KEPT_IMAGES) keptImages.delete(keptImages.keys().next().value!);
}
type Outgoing = Pick<OutboxEntry, "id" | "text" | "images" | "at" | "launcher" | "model"> & Partial<Pick<OutboxEntry, "newId" | "inDoubt" | "error" | "code" | "state" | "wordsOnly" | "acceptedAt" | "clearable" | "queued" | "queueReceipt" | "echoExcluded" | "imageCount">>;

/** Keeps one message's words until its transcript copy arrives (pictures stay in tab memory across navigation, not
 *  localStorage, so they never fill storage). Storage can be full or refused; the message then lasts only as long as the page. */
export function keepOutgoing(key: string, e: Outgoing & { restored?: boolean }) {
  if (conversationKeyDeleted(key)) return;
  const echoExcluded = boundary(key, e.id, e.echoExcluded);
  boundaries.set(boundaryKey(key, e.id), echoExcluded);
  const imageCount = Math.max(e.imageCount ?? 0, e.images.length);
  if (!e.text.trim() && !imageCount) return;
  if (e.images.length) keepImages(keptKey(key, e.id), e.images);
  // Persist the delivery envelope, not the in-memory attachments or reload marker.
  const { images: _images, imageCount: _imageCount, restored: _restored, ...saved } = e;
  try {
    storeValue(keptKey(key, e.id), JSON.stringify({ ...saved, echoExcluded, images: imageCount }));
  } catch {
    // only this page's copy then
  }
}

/** HTTP acceptance keeps the bubble pending across reloads, but never revives a copy already settled by an echo
 *  (possibly in another tab) before the HTTP response arrived. */
export function acceptOutgoing(key: string, id: string, acceptedAt = Date.now(), queued = false, queueReceipt?: OutboxEntry["queueReceipt"]) {
  if (conversationKeyDeleted(key)) return;
  // Navigation can restore the message while its original page's POST is still open. Update that existing bubble
  // too; the original component's setPending no longer reaches it. An already settled entry stays absent.
  const entries = list(key);
  if (entries.some((e) => e.id === id && (e.state !== "sent" || Boolean(e.queued) !== queued))) {
    setOutbox(key, entries.map((e) => e.id === id ? { ...e, state: "sent", queued, acceptedAt, error: undefined, code: undefined, clearable: undefined, newId: undefined, inDoubt: undefined } : e));
  }
  try {
    const saved = storedValue(keptKey(key, id));
    if (saved === null) return;
    storeValue(keptKey(key, id), JSON.stringify({ ...JSON.parse(saved), ...(queueReceipt && { queueReceipt }), state: "sent", queued, acceptedAt, error: undefined, code: undefined, newId: undefined, inDoubt: undefined }));
  } catch {
    // storage unavailable: keep only the current page's bubble
  }
}

export function forgetOutgoing(key: string, id: string) {
  boundaries.delete(boundaryKey(key, id));
  keptImages.delete(keptKey(key, id));
  try {
    removeStoredValue(keptKey(key, id));
  } catch {
    // nothing to clear
  }
}

function keptEntries(key: string): Omit<Outgoing, "images">[] {
  const out: Omit<Outgoing, "images">[] = [];
  try {
    const prefix = keptKey(key, "");
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (!name?.startsWith(prefix)) continue;
      const { images, ...k } = JSON.parse(storedValue(name) ?? "null") as Omit<Outgoing, "images"> & { images?: number };
      if (k.id && typeof k.text === "string") out.push({ ...k, imageCount: typeof images === "number" ? images : 0 });
    }
  } catch {
    // storage unavailable or an unreadable entry: nothing to bring back
  }
  return out;
}

const restored = new Set<string>();

/** After a reload: accepted messages return as sent, without resending; unconfirmed ones as failed with Retry (or Check
 *  when their outcome was uncertain) and Delete, once the transcript is in, so a message that did reach the hub is
 *  settled (settle) before it shows.
 *  `inFlight`: ids this page is sending right now, which already have their bubble. */
export function restoreOutbox(mid: string, sid: string, inFlight: string[] = []) {
  if (conversationDeleted(mid, sid)) return;
  const key = outboxKey(mid, sid);
  const first = !restored.has(key);
  restored.add(key);
  const back = keptEntries(key).filter((k) => {
    // Only the first visit recovers unconfirmed/failed sends. A later transcript update must not turn another tab's
    // live POST into a failed bubble with Retry. Accepted messages can return whenever this conversation is revisited.
    if (k.state !== "sent" && !first) return false;
    if (inFlight.includes(k.id) || list(key).some((e) => e.id === k.id)) return false;
    return true;
  });
  if (!back.length) return;
  const entries = back.map((k): OutboxEntry => {
    const images = keptImages.get(keptKey(key, k.id)) ?? [];
    const missing = Boolean(k.imageCount && images.length < k.imageCount);
    return { ...k, images, state: k.state === "sent" ? "sent" : "failed", code: k.state === "sent" ? undefined : k.code, restored: true, error: k.state === "sent" ? undefined : missing ? t("lib-outbox.not_confirmed_images") : k.error ?? t("lib-outbox.not_confirmed") };
  });
  setOutbox(key, [...list(key), ...entries]);
}

/** Hands local pending composer bubbles (and their in-memory images) into the store outbox when leaving a chat, so
 *  switching away and returning before the transcript echoes keeps both the sending/sent bubble and its images intact. */
export function handOffPending(mid: string, sid: string, pending: readonly OutboxEntry[]) {
  if (!pending.length || conversationDeleted(mid, sid)) return;
  const key = outboxKey(mid, sid);
  const existing = list(key);
  const added = pending.filter((e) => !existing.some((x) => x.id === e.id));
  if (!added.length) return;
  for (const e of added) if (e.images.length) keepImages(keptKey(key, e.id), e.images);
  setOutbox(key, [...existing, ...added]);
}

/** A fresh page for the tests: every conversation can restore its unconfirmed messages once again. */
export function resetRestoredForTests() {
  restored.clear();
  keptImages.clear();
}

/** How the node says your own message went into a Claude outside Persona's terminals (session.send's answer). */
export type DeliveryReply = { delivered_as?: string; relay_reason?: string; queued?: boolean };

/**
 * What to tell you when your own message to a Claude with Persona's plugin went through its message inbox instead of
 * as your input (docs/integrations/claude-integration.md "Owner input through the Persona plugin"): the Agent may not
 * take it as your approval. Nothing when it went in as your input, or when the session has no plugin (it always used
 * the inbox there, and its row says so).
 */
export async function showDeliveryNotice(reply?: DeliveryReply & { waits_on_computer?: boolean }): Promise<void> {
  if (!reply?.waits_on_computer && reply?.delivered_as !== "relayed") return;
  try { (await import("./outbox-receipt")).showDeliveryNotice(reply); }
  catch { /* An optional notice chunk failing to load must never undo an accepted send. */ }
}

async function deliver(mid: string, sid: string, e: OutboxEntry, clearDraft?: string, flight = beginMessageSend(mid, sid, e.id, e.text)): Promise<boolean> {
  const key = outboxKey(mid, sid);
  try {
    // stays sending through a gap (a hub restart); the client_msg_id is the op id
    const r = await inSendOrder(key, () => apiOp<({ launcher_note?: string; waits_on_computer?: boolean } & DeliveryReply & KeptReply) | undefined>(`${sessionPath(mid, sid)}/messages`, {
      ...flight.request,
      method: "POST",
      opId: e.id,
      json: { text: e.text, images: e.images.length ? e.images : undefined, client_msg_id: e.id, launcher: e.launcher || undefined, model: e.model || undefined, clear_draft: clearDraft },
    }));
    if (!flight.current()) return true;
    assertDelivered(r); // a bare operation receipt is no delivery (#10194)
    if (isKept(r)) {
      // the assistant keeps it and sends it by itself: the row's bubble shows it on every device from now on
      flight.finish("failed");
      write(key, list(key).filter((x) => x.id !== e.id));
      showKept(mid, sid, r?.undelivered);
      return true;
    }
    flight.finish("delivered");
    const codex = getState().sessions?.[mid]?.find((s) => s.session_id === sid)?.agent === "codex";
    update(key, e.id, { state: "sent", queued: r?.queued === true, queueReceipt: r?.queued && codex ? { state: "queued" } : undefined, acceptedAt: Date.now(), error: undefined, code: undefined, clearable: undefined });
    showLauncherNote(`${mid}/${sid}`, r?.launcher_note);
    // An outside-terminal Claude took it behind a question only the computer can answer (#5890).
    await showDeliveryNotice(r);
    return true;
  } catch (err) {
    if (!flight.current()) return false;
    if (flight.echoed()) return true;
    flight.finish("failed");
    update(key, e.id, failedWith(err));
    return false;
  } finally {
    flight.finish();
  }
}

/** Shows the message in that conversation and sends it; false when it didn't go (the bubble says why). */
export function sendToSession(mid: string, sid: string, out: { text: string; images?: OutboxImage[] }, opts: { launcher?: string; model?: string } = {}): Promise<boolean> {
  return queueToSession(mid, sid, out, opts).sent;
}

/** sendToSession, also naming the entry it made: for a place that offers its own retry of it (the overview's Continue). */
export function queueToSession(mid: string, sid: string, out: { text: string; images?: OutboxImage[] }, opts: { launcher?: string; model?: string } = {}): { id: string; sent: Promise<boolean> } {
  const key = outboxKey(mid, sid);
  const e: OutboxEntry = { id: uuid(), text: out.text, images: out.images ?? [], at: Date.now(), state: "sending", echoExcluded: outgoingEchoBoundary(mid, sid), launcher: opts.launcher, model: opts.model };
  const flight = beginMessageSend(mid, sid, e.id, e.text);
  noteWritten(e.id, e.at);
  write(key, [...list(key), e]);
  return { id: e.id, sent: deliver(mid, sid, e, undefined, flight) };
}

/** One entry of a conversation's outbox, as it stands. */
export function outboxEntry(mid: string, sid: string, id: string): OutboxEntry | undefined {
  return list(outboxKey(mid, sid)).find((e) => e.id === id);
}

export type OutboxCheck = "applied" | "not_applied" | "unknown" | "stale";
const checks = new Map<string, Promise<OutboxCheck>>();
const rechecks = new Map<string, Set<() => void>>();

/** Every mounted view of a conversation receives late Check refreshes, including for a Check started before a leave
 *  and return. Each cleanup removes only its own registration, leaving other mounted views registered. */
export function registerOutboxRecheck(mid: string, sid: string, recheck: () => void): () => void {
  const key = outboxKey(mid, sid);
  const mounted = rechecks.get(key) ?? new Set<() => void>();
  mounted.add(recheck);
  rechecks.set(key, mounted);
  return () => {
    mounted.delete(recheck);
    if (!mounted.size && rechecks.get(key) === mounted) rechecks.delete(key);
  };
}

/** Read-only reconciliation of an uncertain send: query its original operation, then let the open transcript's ordinary
 *  echo check run. Only a saved success or a reliable echo settles it; only a saved definite failure brings Retry back. */
export function checkOutbox(mid: string, sid: string, id: string): Promise<OutboxCheck> {
  const key = outboxKey(mid, sid), checkKey = `${key}/${id}`;
  const existing = checks.get(checkKey);
  if (existing) return existing;
  const e = list(key).find((x) => x.id === id);
  const queue = e?.queueReceipt?.state === "queued" || e?.queueReceipt?.state === "unknown";
  if (!e || (!queue && (e.state !== "failed" || !e.inDoubt))) return Promise.resolve("stale");
  const token = getToken(), tokenOwner = credentialOwner();
  const current = () => credentialOwner() === tokenOwner && getToken() === token && list(key).find((x) => x.id === id) === e;
  // Start the read immediately. Handle rejection now too, even if the recovery chunk loads after the response.
  const request = queue ? undefined : api<ClientOperation>(`/ops/${encodeURIComponent(id)}`, { token, tokenOwner, isAuthContextCurrent: current }).catch(() => undefined);
  const run = import("./outbox-receipt").then(({ checkReceipt }) => checkReceipt(mid, sid, id, request, current,
    () => rechecks.get(key) ?? [], (patch) => update(key, id, patch)));
  checks.set(checkKey, run);
  const forget = () => { if (checks.get(checkKey) === run) checks.delete(checkKey); };
  void run.then(forget, forget);
  return run;
}

/** A message that already went in another way (the prompt that started a conversation): its bubble until the transcript has it. */
export function noteSent(mid: string, sid: string, out: { text: string; images?: OutboxImage[] }) {
  const key = outboxKey(mid, sid);
  write(key, [...list(key), { id: uuid(), wordsOnly: true, text: out.text, images: out.images ?? [], at: Date.now(), state: "sent" }]);
}

export function retryOutbox(mid: string, sid: string, id: string, clearDraft?: string): Promise<boolean> {
  return retryOutboxEntry(mid, sid, id, clearDraft).sent;
}

/** retryOutbox, also naming the entry the retry is (a new id only after a definite answer). */
export function retryOutboxEntry(mid: string, sid: string, id: string, clearDraft?: string): { id: string; sent: Promise<boolean> } {
  const key = outboxKey(mid, sid);
  const e = list(key).find((x) => x.id === id);
  if (!e || e.state !== "failed") return { id, sent: Promise.resolve(false) };
  // Every entry point is held to the same rule: an uncertain send is checked, never posted again under a new id.
  if (e.inDoubt) return { id, sent: checkOutbox(mid, sid, id).then((result) => result === "applied") };
  if (missingOutboxImages(e)) return { id, sent: Promise.resolve(false) };
  // A gap the hub never answered is retried with the same id (the hub does it at most once). A definite answer stays
  // on the old receipt, so this ordinary Retry is a new operation.
  const next: OutboxEntry = { ...e, id: e.newId ? uuid() : e.id, newId: false, state: "sending", error: undefined, code: undefined, queued: false, queueReceipt: undefined, echoExcluded: outgoingEchoBoundary(mid, sid), acceptedAt: undefined, at: Date.now() };
  const flight = beginMessageSend(mid, sid, next.id, next.text);
  noteWritten(next.id, next.at);
  write(key, list(key).map((x) => (x.id === id ? next : x)));
  return { id: next.id, sent: deliver(mid, sid, next, clearDraft, flight) };
}

/** Drops one message from the conversation's outbox, and its copy kept for reloads; nothing is sent. A failed one is
 *  only on this device, so this is its Delete (#4626). Returns what puts it back where it was (Undo), nothing when it
 *  was not there. */
export function discardOutbox(mid: string, sid: string, id: string): (() => void) | undefined {
  const key = outboxKey(mid, sid);
  const before = list(key);
  const at = before.findIndex((e) => e.id === id);
  if (at < 0) return undefined;
  const gone = before[at];
  write(key, before.filter((e) => e.id !== id));
  return () => {
    const now = list(key);
    if (now.some((e) => e.id === gone.id)) return;
    write(key, [...now.slice(0, at), gone, ...now.slice(at)]);
  };
}

/**
 * "Ask Persona": the text goes to Persona's main conversation (AppModel.askPersona), which opens at once with the message
 * on its way; with no main conversation yet, this one starts it (and becomes it). Throws only when starting fails.
 */
export async function askPersona(text: string): Promise<void> {
  let a = getState().assistant;
  if (!a?.main) {
    await refreshAssistant().catch(() => {});
    a = getState().assistant;
  }
  const chosen = chosenManager() ?? undefined;
  if (a?.main) {
    void sendToMain(a.machine_id, a.main, text, chosen);
    return;
  }
  const r = await startConversation({ prompt: text, main: true });
  // the manager the page showed when it started (it named that one): the conversation's requests go there
  noteConversation(r.session.session_id, chosen);
  noteSent(r.session.machine_id, r.session.session_id, { text });
  void refreshAssistant().catch(() => {});
  navigate(conversationPage(r.session.session_id, r.session.machine_id, chosen));
}

/** Opens owner's main conversation (owner none: the default's) and sends text there with the launcher and model picked
 *  for it. */
export function sendToMain(mid: string, sid: string, text: string, owner: string | undefined): Promise<boolean> {
  navigate(conversationPage(sid, mid, owner));
  const key = outboxKey(mid, sid);
  return sendToSession(mid, sid, { text }, { launcher: pickedLauncher(key), model: pickedModel(key) });
}

// The conversations a page opened for an item's own assistant (a hand-off, an inbox item's Ask Persona, an inbox
// chat's summary): the computer each runs on and whose it is. The page that shows one (PersonaAssistant) finds it there when it
// is another assistant's than the current one, which stays current (docs/assistant/managers.md "Clients": an item's
// things open as themselves and never change the pick).
const homes = new Map<string, { machine: string; manager?: string }>();

/** owner's conversation sid, on computer machine (owner none: the default's): its requests go to owner, and its page
 *  shows it on that computer, whichever assistant is current. */
export function adoptConversation(owner: string | undefined, sid: string, machine: string) {
  noteConversation(sid, otherManager(owner));
  if (sid && machine) homes.set(sid, { machine, manager: owner });
}

/** Where a conversation adopted here runs and whose it is (undefined: none adopted). */
export function adoptedConversation(sid: string): { machine: string; manager?: string } | undefined {
  return homes.get(sid);
}

onConversationDeleted((mid, sid) => {
  const key = outboxKey(mid, sid);
  for (const entry of keptEntries(key)) forgetOutgoing(key, entry.id);
  const prefix = keptKey(key, "");
  for (const k of [...keptImages.keys()]) if (k.startsWith(prefix)) keptImages.delete(k);
  restored.delete(key);
  visibleUsers.delete(key);
});
onCredentialChange(() => { keptImages.clear(); });
