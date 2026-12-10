// App self-update page ("我的 -> 关于 -> 应用更新"): opening checks for an update if none is known yet,
// displays release notes in the active language, downloads the device ABI APK and hands it to the system installer.
import { appInfo, computed, Text, untracked, View } from "nsh";
import { type AppUpdate as Release, updateNotes } from "../lib/app-update";
import { t, uiLanguage } from "../lib/i18n";
import { nav } from "../nav";
import {
  apkForDevice,
  appUpdateChecking,
  appUpdateDownload,
  appUpdateError,
  appUpdateToOffer,
  checkAppUpdate,
  installAppUpdate,
  resetAppUpdateDownload,
  skipAppUpdate,
  startAppUpdateDownload,
} from "../store/app-update";
import { Button, Card, Empty, hasMarkdownContent, Markdown, Page, PageBody, Spinner } from "../ui";

export function AppUpdate() {
  // Check immediately on open unless an update is already known or a check is already running
  untracked(() => {
    if (!appUpdateToOffer() && !appUpdateChecking()) void checkAppUpdate();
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

function Available(props: { update: Release }) {
  const notes = computed(() => {
    const text = updateNotes(props.update, uiLanguage());
    return hasMarkdownContent(text) ? text : "";
  });
  const installed = appInfo().version;
  const download = () => appUpdateDownload();
  const fits = () => apkForDevice(props.update) !== null;
  const label = () => {
    const d = download();
    if (d.state === "downloading") return t("update.downloading", { percent: Math.round(d.percent) });
    if (d.state === "ready") return t("update.install");
    if (d.state === "failed") return t("update.retry");
    return t("update.download");
  };
  const press = () => {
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
        <If when={!fits()}>
          <Text class="text-[14px] text-destructive">{t("update.no_apk")}</Text>
        </If>
        <Button
          label={label()}
          icon={download().state === "failed" ? "refresh" : "download"}
          progress={download().state === "downloading" ? download().percent / 100 : undefined}
          disabled={!fits() || download().state === "downloading"}
          onPress={press}
        />
        <Button
          label={t("update.skip")}
          variant="ghost"
          onPress={() => {
            skipAppUpdate(props.update.build);
            nav.pop();
          }}
        />
      </View>
    </>
  );
}
