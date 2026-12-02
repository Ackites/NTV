// QR code sign-in (for plugins whose manifest declares a @login qrcode setting): a bottom panel shows the QR code the plugin gives and asks it for the scan result every 2 seconds.
// Credentials in plugin-level settings are used on the plugin page and instance-level ones on the add and edit playback source pages, where config holds the settings this source already has
// (as of the moment the panel opens, such as which cloud drive is chosen), passed to the plugin with each call.
// Once confirmed the settings the plugin hands back go to onDone (which stores them and tests the connection) and the panel closes.
// An expired QR code (the plugin says expired, or its expiresIn has passed) stops it and "刷新" starts over; closing the panel cancels the calls in progress.
// An occasional failed poll (a network hiccup) does not interrupt it and the reason only shows after MAX_ERRORS failures in a row.
import { effect, signal, Text, untracked, View } from "nsh";
import { Plugins, type QrMatrix } from "ntv-native";
import { cancellable } from "../lib/cancel";
import { errorMessage } from "../lib/error";
import type { Plugin } from "../store/plugins";
import { refOf } from "../store/settings";
import { Button, Panel, Spinner } from "../ui";
import { QrCode } from "../ui/qr-code";
import { t } from "../lib/i18n";

/** The interval (ms) between polls of the scan result. */
const POLL_MS = 2000;
/** The reason shows only after this many failed polls in a row. */
const MAX_ERRORS = 3;
/** The side length of the QR code (points). */
const QR_SIZE = 240;

type State =
  | { kind: "loading" }
  | { kind: "ready"; matrix: QrMatrix; status: "waiting" | "scanned" }
  | { kind: "expired" }
  | { kind: "error"; message: string };

/** What the QR code is waiting for. */
const statusText = (status: "waiting" | "scanned") => (status === "waiting" ? t("login.waiting") : t("login.scanned"));

export function QrLoginPanel(props: {
  plugin: Plugin;
  open: boolean;
  onClose: () => void;
  /** The settings this playback source already has, for an instance-level sign-in. */
  config?: Record<string, string>;
  /** A successful sign-in: the settings to write (at the same level as the ones the login declares). */
  onDone: (values: Record<string, string>) => void;
}) {
  return (
    <Panel open={props.open} onClose={props.onClose} side="bottom" title={t("login.qr_title")}>
      <If when={props.open}>
        <QrLoginBody plugin={props.plugin} config={untracked(() => props.config ?? {})} onDone={props.onDone} />
      </If>
    </Panel>
  );
}

function QrLoginBody(props: { plugin: Plugin; config: Record<string, string>; onDone: (values: Record<string, string>) => void }) {
  const state = signal<State>({ kind: "loading" });
  /** The state while the QR code shows; null otherwise. */
  const ready = () => {
    const s = state();
    return s.kind === "ready" ? s : null;
  };
  /** The reason for a failure; null without one. */
  const failure = () => {
    const s = state();
    return s.kind === "error" ? s.message : null;
  };
  /** Refreshing: adding one starts over. */
  const round = signal(0);

  effect(() => {
    round();
    const controller = new AbortController();
    untracked(() => void run(controller.signal));
    return () => controller.abort();
  });

  const run = async (signal: AbortSignal) => {
    state.set({ kind: "loading" });
    try {
      const ref = () => cancellable(refOf(props.plugin, props.config), signal);
      const start = await Plugins.loginStart(ref());
      if (signal.aborted) return;
      const matrix = await Promise.resolve(Plugins.qrcode(start.qrcode));
      state.set({ kind: "ready", matrix, status: "waiting" });
      const deadline = start.expiresIn ? Date.now() + start.expiresIn * 1000 : Number.POSITIVE_INFINITY;
      let errors = 0;
      while (!signal.aborted) {
        await wait(POLL_MS, signal);
        if (signal.aborted) return;
        if (Date.now() > deadline) return state.set({ kind: "expired" });
        let result;
        try {
          result = await Plugins.loginPoll(ref(), start.session);
          errors = 0;
        } catch (e) {
          if (signal.aborted) return;
          errors += 1;
          if (errors >= MAX_ERRORS) throw e;
          continue;
        }
        if (signal.aborted) return;
        if (result.status === "done") return props.onDone(result.values);
        if (result.status === "expired") return state.set({ kind: "expired" });
        state.set({ kind: "ready", matrix, status: result.status === "scanned" ? "scanned" : "waiting" });
      }
    } catch (e) {
      if (!signal.aborted) state.set({ kind: "error", message: errorMessage(e) });
    }
  };

  return (
    <View class="items-center gap-4 px-4 pt-2">
      <View class="items-center justify-center" style={{ width: QR_SIZE, height: QR_SIZE }}>
        <If when={ready()} else={<If when={state().kind === "loading"}><Spinner /></If>}>
          {(s) => <QrCode matrix={s().matrix} size={QR_SIZE} label={t("login.qr_label")} />}
        </If>
      </View>
      <If when={ready()}>{(s) => <Text class="text-[15px] text-muted-foreground">{statusText(s().status)}</Text>}</If>
      <If when={state().kind === "expired"}>
        <Text class="text-[15px] text-muted-foreground">{t("login.expired")}</Text>
        <Button label={t("common.refresh")} icon="refresh" variant="secondary" onPress={() => round.update((n) => n + 1)} />
      </If>
      <If when={failure()}>
        {(message) => (
          <>
            <Text class="text-center text-[15px] text-destructive">{message()}</Text>
            <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => round.update((n) => n + 1)} />
          </>
        )}
      </If>
    </View>
  );
}

/** Waits `ms` milliseconds, ending at once on cancellation. The listener is removed afterwards: one signal is waited on hundreds of times (every 2 seconds while the QR code lives) and would pile up otherwise. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
