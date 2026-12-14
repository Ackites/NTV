// App self-update page (Mine -> About -> App update): checks on open if needed, renders release notes
// in the active language, and downloads/installs via Android's APK updater or desktop `nsh/updater`.
import { appInfo, computed, openUrl, Text, untracked, View } from "nsh";
import { updateNotes } from "../lib/app-update";
import { t, uiLanguage } from "../lib/i18n";
import { nav } from "../nav";
import {
  apkForDevice,
  appUpdateChecking,
  appUpdateDownload,
  appUpdateError,
  appUpdateScheduledOnQuit,
  appUpdateToOffer,
  checkAppUpdate,
  desktopUpdateNeedsLocaleRefresh,
  installAppUpdate,
  installAppUpdateOnQuit,
  type OfferedUpdate,
  resetAppUpdateDownload,
  skipAppUpdate,
  startAppUpdateDownload,
} from "../store/app-update";
import { Button, Card, Empty, hasMarkdownContent, Markdown, Page, PageBody, Spinner } from "../ui";

export function AppUpdate() {
  // Check immediately on open unless an up-to-date offer is already loaded or a check is running
  untracked(() => {
    if ((!appUpdateToOffer() || desktopUpdateNeedsLocaleRefresh()) && !appUpdateChecking()) {
      void checkAppUpdate();
    }
  });
  return (
    <Page title={t("update.title")} onBack={() => nav.pop()}>
      <PageBody class="gap-6">
        <If when={appUpdateToOffer()} else={<NoUpdate />}>
          {(update) => <Available update={update()} />}
        </If>
      </PageBody>
    </Page>
  );
}

function NoUpdate() {
  return (
    <If
      when={!appUpdateChecking()}
      else={
        <View class="items-center py-12">
          <Spinner />
        </View>
      }
    >
      {() => (
        <Empty
          icon={appUpdateError() ? "alert" : "check"}
          title={appUpdateError() ? t("update.check") : t("update.up_to_date")}
          description={appUpdateError() ?? undefined}
        >
          <Button label={t("update.check")} variant="secondary" onPress={() => void checkAppUpdate()} />
        </Empty>
      )}
    </If>
  );
}

function Available(props: { update: OfferedUpdate }) {
  const notes = computed(() => {
    const u = props.update;
    const text = u.kind === "android" ? updateNotes(u, uiLanguage()) : u.notes;
    return hasMarkdownContent(text) ? text : "";
  });
  const installed = appInfo().version;
  const download = () => appUpdateDownload();
  const isDesktop = () => props.update.kind === "desktop";
  const canSelfInstall = () => (props.update.kind === "desktop" ? props.update.canInstall : apkForDevice(props.update) !== null);

  const label = () => {
    if (props.update.kind === "desktop" && !props.update.canInstall) return t("update.open_download");
    const d = download();
    if (d.state === "downloading") return t("update.downloading", { percent: Math.round(d.percent) });
    if (d.state === "ready") return isDesktop() ? t("update.restart_install") : t("update.install");
    if (d.state === "failed") return t("update.retry");
    return t("update.download");
  };

  const press = () => {
    if (props.update.kind === "desktop" && !props.update.canInstall) {
      void openUrl(props.update.url);
      return;
    }
    const state = untracked(download).state;
    if (state === "ready") return installAppUpdate();
    if (state === "failed") resetAppUpdateDownload();
    if (state === "failed" || state === "idle") startAppUpdateDownload(props.update);
  };

  return (
    <>
      <View class="gap-1 pt-2">
        <Text class="text-[22px] font-bold text-foreground">{t("update.new_version", { version: props.update.version })}</Text>
        <If when={installed}>
          {(version) => <Text class="text-[15px] text-muted-foreground">{t("about.version", { version: version() })}</Text>}
        </If>
      </View>
      <If when={notes()}>
        {(text) => (
          <Card padded>
            <Markdown text={text()} />
          </Card>
        )}
      </If>
      <View class="gap-3">
        <If when={download().error}>
          {(reason) => <Text class="text-[14px] text-destructive">{t("update.download_failed", { reason: reason() })}</Text>}
        </If>
        <If when={props.update.kind === "android" && !canSelfInstall()}>
          <Text class="text-[14px] text-destructive">{t("update.no_apk")}</Text>
        </If>
        <Button
          label={label()}
          icon={download().state === "failed" || (isDesktop() && canSelfInstall() && download().state === "ready") ? "refresh" : "download"}
          progress={download().state === "downloading" ? download().percent / 100 : undefined}
          disabled={(props.update.kind === "android" && !canSelfInstall()) || download().state === "downloading"}
          onPress={press}
        />
        <If when={isDesktop() && canSelfInstall() && download().state === "ready"}>
          <Button
            label={appUpdateScheduledOnQuit() ? t("update.scheduled_on_quit") : t("update.install_on_quit")}
            icon={appUpdateScheduledOnQuit() ? "check" : undefined}
            variant="secondary"
            disabled={appUpdateScheduledOnQuit()}
            onPress={() => void installAppUpdateOnQuit()}
          />
        </If>
        <Button
          label={t("update.skip")}
          variant="ghost"
          onPress={() => {
            skipAppUpdate(props.update);
            nav.pop();
          }}
        />
      </View>
    </>
  );
}
