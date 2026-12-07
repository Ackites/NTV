// A newer release of the app ("我的 → 关于 → 应用更新"): the version found, what changed, and the one button that downloads the APK of
// this device's ABI and hands it to the system installer. The check itself is store/app-update (it runs once per start in the background);
// opening this page checks again when no update is known yet, so the user sees the result of a fresh check.
import { appInfo, Text, untracked, View } from "nsh";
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
import { Button, Card, Empty, Page, PageBody, Spinner } from "../ui";

export function AppUpdate() {
  // Opened to see whether there is one: checks unless one is already known or a check is running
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

/** Nothing to offer: the check is running, it failed (with its reason), or the app is up to date. */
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

/** The update found: its version against the installed one, its notes and the download and install actions. */
function Available(props: { update: Release }) {
  const notes = () => updateNotes(props.update, uiLanguage());
  const installed = appInfo().version;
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
            <Text class="text-[15px] leading-6 text-foreground">{text()}</Text>
          </Card>
        )}
      </If>
      <Actions update={props.update} />
    </>
  );
}

/** The button the download's state decides (update, its progress, install, retry), the failure reason and skipping the version. */
function Actions(props: { update: Release }) {
  const download = () => appUpdateDownload();
  const fits = () => apkForDevice(props.update) !== null;
  return (
    <View class="gap-3">
      <If when={download().error}>
        {(reason) => <Text class="text-[14px] text-destructive">{t("update.download_failed", { reason: reason() })}</Text>}
      </If>
      <If when={!fits()}>
        <Text class="text-[14px] text-destructive">{t("update.no_apk")}</Text>
      </If>
      <PrimaryAction update={props.update} disabled={!fits()} />
      <Button
        label={t("update.skip")}
        variant="ghost"
        onPress={() => {
          skipAppUpdate(props.update.build);
          nav.pop();
        }}
      />
    </View>
  );
}

/** One button whose label, progress and action follow the download: update → downloading n% → install, or retry after a failure. */
function PrimaryAction(props: { update: Release; disabled: boolean }) {
  const download = () => appUpdateDownload();
  const label = () => {
    switch (download().state) {
      case "downloading":
        return t("update.downloading", { percent: Math.round(download().percent) });
      case "ready":
        return t("update.install");
      case "failed":
        return t("update.retry");
      default:
        return t("update.download");
    }
  };
  const press = () => {
    switch (untracked(download).state) {
      case "ready":
        installAppUpdate();
        return;
      case "failed":
        resetAppUpdateDownload();
        startAppUpdateDownload(props.update);
        return;
      case "idle":
        startAppUpdateDownload(props.update);
        return;
    }
  };
  return (
    <Button
      label={label()}
      icon={download().state === "failed" ? "refresh" : "download"}
      progress={download().state === "downloading" ? download().percent / 100 : undefined}
      disabled={props.disabled || download().state === "downloading"}
      onPress={press}
    />
  );
}
