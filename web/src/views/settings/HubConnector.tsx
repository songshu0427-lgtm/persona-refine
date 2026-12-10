// Settings › Connectors' hub connectors (iOS ConnectorsSection's rows, HubConnectorView, ConnectorSignInSections,
// GitHubConnectorSections, GitHubInboxSettings; docs/extensions/connectors.md): GitHub, Telegram and any extension's connector, as
// GET /api/v1/connectors lists them. A page shows how one is doing, as whom, where its sign-in comes from and what is
// wrong (with the steps to fix it); one the user signs in to here (`login`) also gets its switch, the sign-in a step
// at a time (fields the hub asks for, GitHub's device code, or a QR code to scan), "Add to knowledge base" / "Add to Inbox", sign-out and delete. GitHub adds
// where its token comes from (a computer's gh, or the device flow), the scopes it lacks, and its inbox options.
// Messages (iMessage) adds "Hand to Persona" and deleting what the hub kept (iOS MessagesConnectorView, /api/v1/imessage…).
import { OwnerMark } from "./OwnerMark";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorText } from "../../lib/api";
import { otherManager, ownedSub, pinManagerAt, sameManager, useChosenManager } from "../../lib/manager-choice";
import { isOpenBeside } from "./open-beside";
import {
  canSendStep, connectorBrand, connectorLogin, connectorLogout, connectorState, connectorSummary, connectorTone,
  deleteConnectorData, deletedLine, fieldInput, githubAuth, githubMachineLine, githubMachineWarns,
  githubScopeAdvice, isEnabled, isPolledStep, isSignedIn, isStarting, listConnectors, logoutMessage, otherConnectors, setConnector, setGitHubAuth,
  signInFooter, signsInHere, stepView, storesData, switchFooter, switchLabel, undescribed,
  type ConnectorPrompt, type ConnectorTone, type GitHubAuth, type HubConnector,
} from "../../lib/connectors";
import { useChannels } from "../../lib/channels";
import { ago } from "../../lib/format";
import { useLarkOn } from "../../lib/store";
import { latestRequest } from "../../lib/visible-poll";
import { Button, copyText, cx, Dialog, IconButton, Loading, Spinner, toast } from "../../ui/atoms";
import { BrandMark } from "../../ui/BrandMark";
import { Icon } from "../../ui/icons";
import { t } from "../../i18n";
import { ChannelLink } from "./Channels";
import { QRCode, QRLinkStep, QRStep, UnsupportedStep, useStepPolling } from "./LoginSteps";
import { Group, Switch } from "./SettingsParts";
import { scoped, useScope } from "../../lib/current-assistant";
import { OfflineState, useShownOffline } from "../ManagerParts";

const DOT: Record<ConnectorTone, string> = { green: "bg-green", orange: "bg-orange", red: "bg-red", idle: "bg-line-strong" };
const fieldClass = "h-8 w-full rounded-control bg-field px-2.5 text-[12.5px] text-ink shadow-inset-field outline-none placeholder:text-ink-3 focus:shadow-[inset_0_0_0_1px_var(--accent)] disabled:opacity-60";

function Mark({ id, size }: { id: string; size: number }) {
  const brand = connectorBrand(id);
  if (brand) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-[9px] bg-surface shadow-hairline" style={{ width: size, height: size }}>
        <BrandMark brand={brand} size={size} fit="tile" />
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center justify-center rounded-[9px] bg-accent-tint text-accent-ink" style={{ width: size, height: size }}>
      <Icon name="link" size={Math.round(size * 0.45)} />
    </span>
  );
}

// ── the rows on Settings › Connectors ────────────────────

/** `openBeside`: the connector open beside the list (Settings' two columns): its row is marked current, and every row
 *  puts its state under its name, so the narrow column shows the name whole. */
export function ConnectorList({ onOpen, onLarkCli, openBeside }: { onOpen: (id: string) => void; onLarkCli?: (connector: HubConnector | null) => void; openBeside?: string | null }) {
  const [all, setAll] = useState<HubConnector[] | null>(null);
  const [error, setError] = useState("");
  const lark = useLarkOn();
  const picked = useChosenManager();
  useEffect(() => {
    listConnectors()
      .then((l) => {
        setAll(l);
        setError("");
      })
      .catch((e) => setError(errorText(e)));
  }, []);
  // the current assistant's connectors only (each assistant has its own built-ins, docs/assistant/managers.md "The current
  // assistant"); a row opens that assistant's copy. With one assistant, the list as it is.
  const scope = useScope();
  const list = useMemo(() => all && scoped(otherConnectors(all, lark), scope), [all, lark, scope]);
  // the chat connector's command-line sign-in the Feishu bot's dialog offers is the current assistant's copy
  useEffect(() => {
    if (all) onLarkCli?.(scoped(all, scope).find((c) => c.id === "larkcli") ?? null);
  }, [all, scope, onLarkCli]);
  // an offline current assistant: the hub's merged list leaves it out, so an empty list says it is offline (as the inbox does)
  const offline = useShownOffline();
  if (list?.length === 0) {
    return offline ? (
      <Group title={t("settings-hubconnector.more_title")}>
        <OfflineState offline={offline} ring="ring-surface" className="py-8" />
      </Group>
    ) : null;
  }
  return (
    <Group title={t("settings-hubconnector.more_title")} footer={t("settings-hubconnector.more_footer")}>
      {!list && !error && <div className="px-4 py-3"><Loading /></div>}
      {error && <p className="px-4 py-3 text-[12.5px] text-red">{t("settings-hubconnector.list_failed", { error })}</p>}
      {(list ?? []).map((c) => {
        // a route without @manager opens the current assistant's copy
        const current = isOpenBeside(openBeside, c.id, c.manager, picked);
        const state = (
          <span className={cx("flex min-w-0 items-center gap-1.5 text-ink-2", openBeside !== undefined ? "mt-0.5 text-submeta" : "text-[12.5px]")}>
            <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", DOT[connectorTone(c)])} />
            <span className="truncate">{connectorSummary(c)}</span>
          </span>
        );
        const name = <span className={cx("min-w-0 truncate text-[13px] text-ink", openBeside !== undefined ? "block" : "flex-1")}>{c.name}</span>;
        return (
          <button key={`${c.manager ?? ""}:${c.id}`} type="button" data-connector-row={c.id} data-manager={c.manager ?? ""} aria-current={current || undefined} onClick={() => onOpen(ownedSub(c.id, c.manager))}
            className={cx("flex w-full items-center gap-3 px-4 py-2.5 text-left whitespace-nowrap transition-colors", current ? "bg-accent-tint" : "hover:bg-hover")}>
            <Mark id={c.id} size={32} />
            {openBeside !== undefined ? (
              <span className="min-w-0 flex-1">
                {name}
                {state}
              </span>
            ) : (
              <>
                {name}
                {state}
              </>
            )}
            <Icon name="chevronRight" size={12} stroke={2} className="shrink-0 text-ink-3" />
          </button>
        );
      })}
    </Group>
  );
}

// ── one connector's page ─────────────────────────────────

/** `manager`: whose connector (another manager's, opened from its extension's page, docs/assistant/managers.md "Clients"): the
 *  merged list's copy of that manager, and every request of the page names it while it is open; none: the current assistant's (Connectors fills it in). */
/** `onBack`: none where the page's top bar has the way back (a phone). */
export function ConnectorDetail({ id, manager, onBack, onChannel }: { id: string; manager?: string; onBack?: () => void; onChannel?: (id: string, manager?: string) => void }) {
  useLayoutEffect(() => pinManagerAt([`/connectors/${encodeURIComponent(id)}`], otherManager(manager)), [id, manager]);
  const [c, setC] = useState<HubConnector | null>(null);
  const [failure, setFailure] = useState("");
  const [loading, setLoading] = useState(true);

  // Only the newest read of this connector lands: an older answer arriving late, or one for a page already left (or
  // another id), is dropped. `pending` lets the start-up poll skip a tick while a read is still on its way.
  const reads = useRef<{ request: ReturnType<typeof latestRequest<HubConnector[]>>; pending: number } | null>(null);
  const load = useCallback(async (quietly = false) => {
    const r = reads.current;
    if (!r) return;
    if (!quietly) setLoading(true);
    r.pending++;
    try {
      await r.request.run(listConnectors);
    } finally {
      r.pending--;
    }
  }, []);
  useEffect(() => {
    const request = latestRequest<HubConnector[]>(
      (list) => {
        const found = list.find((x) => x.id === id && sameManager(x.manager, manager)) ?? null;
        setC(found);
        setFailure(found ? "" : t("settings-hubconnector.not_on_hub"));
        setLoading(false);
      },
      (e) => {
        setFailure(t("settings-hubconnector.status_failed", { error: errorText(e) }));
        setLoading(false);
      },
    );
    const r = { request, pending: 0 };
    reads.current = r;
    void load();
    return () => {
      request.dispose();
      if (reads.current === r) reads.current = null;
    };
  }, [id, manager, load]);

  // Switched on, its program takes a moment to start and say it signs in: asked again every second (15 s at most),
  // a tick skipped while the last read hasn't answered.
  const starting = isStarting(c);
  useEffect(() => {
    if (!starting) return;
    let n = 0;
    const timer = setInterval(() => {
      if (++n > 15) clearInterval(timer);
      else if (!reads.current?.pending) void load(true);
    }, 1000);
    return () => clearInterval(timer);
  }, [starting, load]);

  const reload = () => load(true);
  const title = c?.name ?? (id === "github" ? "GitHub" : id);
  const rateLimited = c?.status === "rate_limited";
  const err = c?.error || failure;

  return (
    <div>
      <div className="mb-3 flex items-center gap-2">
        {onBack && <Button tone="quiet" icon="chevronLeft" onClick={onBack} className="-ml-2">{t("settings-hubconnector.back")}</Button>}
        <OwnerMark manager={manager} />
        <span className="flex-1" />
        <IconButton icon="retry" label={t("settings-hubconnector.recheck")} onClick={() => void load()} disabled={loading} />
      </div>

      <section className="mb-6 overflow-hidden rounded-card bg-surface shadow-card">
        <div className="flex items-center gap-3 px-4 py-3.5">
          <Mark id={id} size={44} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold text-ink">{c?.account || title}</h2>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-ink-3">
              <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", DOT[connectorTone(c)])} />
              <span className="truncate">{c ? connectorState(c) : loading ? t("settings-hubconnector.checking") : t("settings-hubconnector.no_status")}</span>
            </div>
          </div>
          {loading && <Spinner />}
        </div>
        {c?.via && <InfoRow k={t("settings-hubconnector.signed_in_via")} v={c.via} />}
        {c?.last_sync && <InfoRow k={t("settings-hubconnector.last_sync")} v={ago(c.last_sync)} />}
        {err && <p className={cx("border-t border-line px-4 py-2.5 text-[12px] break-words select-text", rateLimited ? "text-ink-2" : "text-red")}>{err}</p>}
      </section>
      {onChannel && <ChannelLink id={id} manager={manager} onOpen={onChannel} />}
      {c && !signsInHere(c) && !undescribed(c) && (
        <p className="-mt-4 mb-6 px-1 text-[11.5px] leading-relaxed text-ink-3">{t("settings-hubconnector.hub_side_note")}</p>
      )}

      {c && id === "github" && signsInHere(c) && <GitHubSections c={c} reload={reload} />}
      {c && id !== "github" && (signsInHere(c) || undescribed(c)) && <SignInSections c={c} reload={reload} />}

      {c && c.status !== "ok" && !!c.guide?.length && (
        <Group title={t("settings-hubconnector.fix_title")}>
          {c.guide.map((step, i) => (
            <div key={i} className="flex items-baseline gap-3 px-4 py-2.5">
              <span className="w-4 shrink-0 text-[12px] font-semibold text-accent-ink tabular-nums">{i + 1}</span>
              <span className="min-w-0 text-[13px] leading-relaxed text-ink select-text">{step}</span>
            </div>
          ))}
          <div className="px-4 py-2.5">
            <Button tone="secondary" icon="retry" onClick={() => void load()} busy={loading}>{t("settings-hubconnector.recheck")}</Button>
          </div>
        </Group>
      )}
    </div>
  );
}

function InfoRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center gap-3 border-t border-line px-4 py-2.5">
      <span className="shrink-0 text-[13px] text-ink">{k}</span>
      <span className="min-w-0 flex-1 truncate text-right text-[12.5px] text-ink-2" title={v}>{v}</span>
    </div>
  );
}

// ── switch, feeds, sign-out and delete ───────────────────

/** What a page's actions share: busy while one runs, the hub's errors as toasts. */
function useActions(id: string, reload: () => Promise<void>) {
  const [busy, setBusy] = useState("");
  const run = async (what: string, fn: () => Promise<unknown>, done?: (r: unknown) => void) => {
    setBusy(what);
    try {
      const r = await fn();
      done?.(r);
      await reload();
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      setBusy("");
    }
  };
  return { busy, run, id };
}
type Actions = ReturnType<typeof useActions>;

function SwitchGroup({ c, a }: { c: HubConnector; a: Actions }) {
  return (
    <Group footer={switchFooter(c)}>
      <div className="flex items-center gap-3 px-4 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{switchLabel(c)}</span>
        {a.busy === "enabled" && <Spinner />}
        <Switch on={isEnabled(c)} disabled={!!a.busy} label={switchLabel(c)} onChange={(on) => void a.run("enabled", () => setConnector(c.id, { enabled: on }))} />
      </div>
    </Group>
  );
}

function DataGroup({ c, a, logout }: { c: HubConnector; a: Actions; logout: boolean }) {
  const [confirm, setConfirm] = useState<"" | "logout" | "delete">("");
  const [deleted, setDeleted] = useState("");
  const showsLogout = logout && (isSignedIn(c) || !!c.via);
  const stores = storesData(c); // a chat bot (WeChat) keeps nothing to delete
  if (!showsLogout && !stores) return null;
  return (
    <Group footer={deleted || (stores ? t("settings-hubconnector.data_footer") : undefined)}>
      {showsLogout && (
        <div className="px-4 py-2.5">
          <button type="button" disabled={!!a.busy} onClick={() => setConfirm("logout")} className="text-[13px] whitespace-nowrap text-red hover:underline disabled:opacity-50">{t("settings-hubconnector.sign_out")}</button>
        </div>
      )}
      {stores && (
        <div className="px-4 py-2.5">
          <button type="button" disabled={!!a.busy} onClick={() => setConfirm("delete")} className="text-[13px] whitespace-nowrap text-red hover:underline disabled:opacity-50">{t("settings-hubconnector.delete_data")}</button>
        </div>
      )}
      <Confirm
        open={confirm === "logout"}
        title={t("settings-hubconnector.sign_out_title", { name: c.name })}
        message={logoutMessage(c)}
        action={t("settings-hubconnector.sign_out")}
        busy={a.busy === "logout"}
        onClose={() => setConfirm("")}
        onConfirm={() => void a.run("logout", () => connectorLogout(c.id), () => setConfirm(""))}
      />
      <Confirm
        open={confirm === "delete"}
        title={t("settings-hubconnector.delete_data_title", { name: c.name })}
        message={t("settings-hubconnector.delete_data_message", { name: c.name })}
        action={t("settings-hubconnector.delete")}
        busy={a.busy === "delete"}
        onClose={() => setConfirm("")}
        onConfirm={() => void a.run("delete", () => deleteConnectorData(c.id), (r) => (setDeleted(deletedLine(r as object)), setConfirm("")))}
      />
    </Group>
  );
}

function Confirm({ open, title, message, action, busy, onClose, onConfirm }: {
  open: boolean;
  title: string;
  message: string;
  action: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title={title}
      width={420}
      footer={
        <>
          <Button tone="quiet" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button tone="danger" busy={busy} onClick={onConfirm}>{action}</Button>
        </>
      }
    >
      <p className="text-[12.5px] leading-relaxed text-ink-2">{message}</p>
    </Dialog>
  );
}

// ── signing in, a step at a time ─────────────────────────

/** A connector the user signs in to here (Telegram, an extension's): switch, sign-in, sign-out and delete. */
function SignInSections({ c, reload }: { c: HubConnector; reload: () => Promise<void> }) {
  const a = useActions(c.id, reload);
  return (
    <>
      <SwitchGroup c={c} a={a} />
      {isEnabled(c) && !isSignedIn(c) && (signsInHere(c) ? (
        <SignInSteps c={c} reload={reload} footer={signInFooter(c)} />
      ) : (
        // Just switched on: its program has not started yet (the page asks again every second).
        <Group><p className="px-4 py-3 text-[12.5px] text-ink-3">{t("settings-hubconnector.starting", { name: c.name })}</p></Group>
      ))}
      <DataGroup c={c} a={a} logout />
    </>
  );
}

export function SignInSteps({ c, reload, footer, startLabel, startTone = "accent", bare, autoStart }: {
  c: HubConnector;
  reload: () => Promise<void>;
  footer?: string;
  startLabel?: string;
  /** The start button's tone: the default accent, or quiet where signing in is a secondary action. */
  startTone?: "accent" | "quiet";
  /** Draw only the step content so a caller can place it inside its own section. */
  bare?: boolean;
  /** Start signing in once, as soon as this is drawn: the step that follows another the user just finished (#5818). */
  autoStart?: boolean;
}) {
  const [prompt, setPrompt] = useState<ConnectorPrompt | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true; // again after StrictMode's extra unmount in development
    return () => void (live.current = false);
  }, []);
  // Also a channel (WeChat): a step this page cannot draw can be done in Settings › Channels instead.
  const isChannel = useChannels().some((x) => x.id === c.id);

  /** True when signing in is done. */
  const send = useCallback(async (step: string, vals: Record<string, string>, quiet = false): Promise<boolean> => {
    if (!quiet) setBusy(true);
    try {
      const p = await connectorLogin(c.id, step, vals);
      if (!live.current) return false;
      if (p.done) {
        setPrompt(null);
        setValues({});
        toast(t("settings-hubconnector.signed_in", { name: p.account || c.name }), "ok");
        await reload();
        return true;
      }
      setPrompt((cur) => {
        if (p.step !== cur?.step) setValues({}); // a new step: its fields start empty
        return p;
      });
      if (!quiet) await reload(); // the status above follows (credentials saved: api_id shown)
    } catch (e) {
      if (live.current) toast(errorText(e), "error");
    } finally {
      if (!quiet && live.current) setBusy(false);
    }
    return false;
  }, [c.id, c.name, reload]);
  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    void send("", {});
  }, [autoStart, send]);

  // A code on screen (GitHub's device flow) or a QR code to scan (WeChat): ask again every interval the hub gave
  // until the user has entered / scanned it.
  useStepPolling(isPolledStep(prompt) ? prompt : null, (step) => send(step, {}, true), prompt?.kind === "qr" ? 3 : 5);

  const cancel = () => (setPrompt(null), setValues({}));
  const body = !prompt ? (
    <div className="px-4 py-3">
      <Button tone={startTone} busy={busy} onClick={() => void send("", {})}>{startLabel ?? t("settings-hubconnector.sign_in_to", { name: c.name })}</Button>
    </div>
  ) : (
    <SignInStep
      name={c.name}
      prompt={prompt}
      values={values}
      busy={busy}
      isChannel={isChannel}
      onChange={(name, v) => setValues((cur) => ({ ...cur, [name]: v }))}
      onSubmit={() => void send(prompt.step ?? "", values)}
      onRestart={() => (cancel(), void send("", {}))}
      onCancel={cancel}
    />
  );
  if (bare) return body;
  return (
    <Group title={t("settings-hubconnector.sign_in")} footer={footer}>
      {body}
    </Group>
  );
}

/** One sign-in step as the hub sent it: its hint and error, then fields, a device code, a QR code, or why it can't be drawn. */
export function SignInStep({ name, prompt, values, busy, isChannel, onChange, onSubmit, onRestart, onCancel }: {
  name: string;
  prompt: ConnectorPrompt;
  values: Record<string, string>;
  busy: boolean;
  isChannel?: boolean;
  onChange: (field: string, value: string) => void;
  onSubmit: () => void;
  onRestart: () => void;
  onCancel: () => void;
}) {
  const view = stepView(prompt);
  const canSend = canSendStep(prompt, values) && !busy;
  return (
    <>
      {(prompt.hint || prompt.error) && (
        <div className="flex flex-col gap-1 px-4 py-2.5">
          {prompt.hint && <p className="text-[12.5px] leading-relaxed text-ink-2">{prompt.hint}</p>}
          {prompt.error && <p role="alert" className="text-[12px] text-red">{prompt.error}</p>}
        </div>
      )}
      {view === "device_code" ? (
        <div className="flex flex-col gap-3 px-4 py-3">
          {prompt.qr?.rows.length ? (
            // The link carries the code (Lark's, #5818): scanning it on the phone needs nothing typed; the code and
            // the link stay below for doing it on this computer.
            <div className="flex flex-col items-center gap-2 pb-1">
              <QRCode rows={prompt.qr.rows} label={t("settings-hubconnector.qr_label")} />
              <p className="text-center text-[12.5px] text-ink-2">{t("settings-hubconnector.scan_to_authorize")}</p>
            </div>
          ) : null}
          <div className="flex items-center gap-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[26px] font-semibold tracking-[0.12em] text-ink select-all">{prompt.user_code}</span>
            <IconButton
              icon="copy"
              label={t("settings-hubconnector.copy_code")}
              onClick={() => void copyText(prompt.user_code ?? "", { done: t("settings-hubconnector.code_copied"), failed: t("settings-hubconnector.copy_failed") })}
            />
          </div>
          <p className="flex items-center gap-2 text-[12.5px] text-ink-3"><Spinner size={11} />{t("settings-hubconnector.waiting_auth", { name })}</p>
          {prompt.url && (
            <div>
              <Button tone={prompt.qr?.rows.length ? "secondary" : "accent"} icon="external" onClick={() => window.open(prompt.url, "_blank", "noopener,noreferrer")}>{t("settings-hubconnector.open_to_enter_code", { name })}</Button>
            </div>
          )}
        </div>
      ) : view === "qr" ? (
        <QRStep rows={prompt.qr!.rows} app={name} label={t("settings-hubconnector.qr_label")} onCancel={onCancel} />
      ) : view === "qr_link" ? (
        <QRLinkStep url={prompt.url!} app={name} onCancel={onCancel} />
      ) : view === "unsupported" ? (
        <UnsupportedStep elsewhere={isChannel ? t("settings-hubconnector.bind_in_channels", { name }) : undefined} onRestart={onRestart} onCancel={onCancel} />
      ) : (
        <form
          className="flex flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSend) onSubmit();
          }}
        >
          {(prompt.fields ?? []).map((f) => {
            const input = fieldInput(f);
            return (
              <label key={f.name} className="flex items-center gap-3 border-b border-line px-4 py-2">
                <span className="w-[96px] shrink-0 truncate text-[13px] text-ink">{f.label}</span>
                <input
                  value={values[f.name] ?? ""}
                  onChange={(e) => onChange(f.name, e.target.value)}
                  type={input.type}
                  inputMode={input.inputMode}
                  autoComplete={input.autoComplete}
                  placeholder={f.placeholder ?? f.label}
                  spellCheck={false}
                  autoCapitalize="off"
                  disabled={busy}
                  className={cx(fieldClass, "font-mono")}
                />
              </label>
            );
          })}
          <div className="flex items-center gap-2 px-4 py-2.5">
            <Button type="submit" tone="accent" disabled={!canSend} busy={busy}>{busy ? t("settings-hubconnector.verifying") : t("settings-hubconnector.next")}</Button>
            <Button tone="quiet" onClick={onCancel} disabled={busy}>{t("common.cancel")}</Button>
          </div>
        </form>
      )}
    </>
  );
}

// ── GitHub ───────────────────────────────────────────────

function GitHubSections({ c, reload }: { c: HubConnector; reload: () => Promise<void> }) {
  const a = useActions(c.id, reload);
  const [auth, setAuth] = useState<GitHubAuth | null>(null);
  const [authError, setAuthError] = useState("");
  const [choosing, setChoosing] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(0); // remounts the sign-in when the source changes

  const loadAuth = useCallback(() => {
    githubAuth().then((x) => (setAuth(x), setAuthError("")), (e) => setAuthError(errorText(e)));
  }, []);
  useEffect(loadAuth, [loadAuth]);

  const choose = async (machine: string | null) => {
    setChoosing(machine ?? "device");
    try {
      setAuth(await setGitHubAuth(machine));
      setSignIn((n) => n + 1);
      await reload();
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      setChoosing(null);
    }
  };

  const row = (key: string, icon: "machine" | "key", title: string, sub: string, warn: boolean, selected: boolean, onPick: () => void) => (
    <button
      key={key}
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={choosing !== null}
      onClick={onPick}
      className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors enabled:hover:bg-hover disabled:cursor-default"
    >
      <Icon name={icon} size={15} className="shrink-0 text-ink-3" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] text-ink">{title}</span>
        <span className={cx("mt-0.5 block truncate text-[11.5px]", warn ? "text-orange" : "text-ink-3")}>{sub}</span>
      </span>
      {choosing === key ? <Spinner /> : selected ? <Icon name="check" size={14} stroke={2.6} className="shrink-0 text-accent-ink" /> : null}
    </button>
  );

  const missing = auth?.missing ?? [];
  return (
    <>
      <SwitchGroup c={c} a={a} />
      <Group title={t("settings-hubconnector.source_title")} footer={t("settings-hubconnector.source_footer")}>
        <div role="radiogroup" aria-label={t("settings-hubconnector.source_title")} className="divide-y divide-line">
          {!auth && !authError && <p className="flex items-center gap-2 px-4 py-3 text-[12.5px] text-ink-3"><Spinner size={11} />{t("settings-hubconnector.source_loading")}</p>}
          {authError && <p className="px-4 py-3 text-[12.5px] text-red">{t("settings-hubconnector.source_failed", { error: authError })}</p>}
          {auth?.machines.map((m) => row(m.id, "machine", m.name, githubMachineLine(m), githubMachineWarns(m), auth.source === "machine" && auth.machine === m.id, () => void choose(m.id)))}
          {auth && row("device", "key", t("settings-hubconnector.device_flow"), t("settings-hubconnector.device_flow_detail"), false, auth.source === "device", () => void choose(null))}
        </div>
      </Group>
      {auth?.source === "device" && isEnabled(c) && !isSignedIn(c) && (
        <SignInSteps key={signIn} c={c} reload={async () => (await reload(), loadAuth())} footer={t("settings-hubconnector.device_flow_footer")} />
      )}
      {auth && missing.length > 0 && isSignedIn(c) && (
        <Group title={t("settings-hubconnector.missing_scopes")}>
          <div className="flex items-start gap-2.5 px-4 py-3">
            <Icon name="info" size={14} className="mt-0.5 shrink-0 text-orange" />
            <p className="min-w-0 text-[13px] leading-relaxed text-ink select-text">{githubScopeAdvice(auth, missing)}</p>
          </div>
          {missing.flatMap((m) => m.affects).map((x) => <p key={x} className="px-4 py-2 text-[12.5px] text-ink-2">{x}</p>)}
        </Group>
      )}
      <DataGroup c={c} a={a} logout={false} />
    </>
  );
}
