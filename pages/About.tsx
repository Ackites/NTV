// About: the app's logo, name and version ("我的" → about), the app update entry (where the app installs updates itself) and the open
// source licenses of what the app ships. The version comes from nsh.json at build time (appInfo) rather than being maintained separately.
import { appInfo, Image, Text, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { appUpdateToOffer } from "../store/app-update";
import { canUpdate } from "../store/capabilities";
import { Badge, FORM, IconTile, ListItem, ListSection, Page, PageBody, Separator } from "../ui";

/** The version for humans, "Version 1.0.0" (the build number only tells the system which is newer and is not shown); empty when the build gives no version. */
export function versionLabel(): string {
  const { version } = appInfo();
  return version ? t("about.version", { version }) : "";
}

export function About() {
  const name = appInfo().name ?? "NTV";
  const desktop = FORM === "desktop";
  return (
    <Page title={t("about.title")} onBack={() => nav.pop()}>
      <PageBody class={desktop ? "gap-6" : "gap-8"}>
        <If
          when={desktop}
          else={
            <View class="items-center gap-3 pt-8">
              <Image src={logo} fadeDuration={0} class="h-24 w-24" accessibilityLabel={t("about.icon", { name })} />
              <Text class="text-[22px] font-bold text-foreground">{name}</Text>
              <If when={versionLabel()}>{(label) => <Text class="text-[15px] text-muted-foreground">{label()}</Text>}</If>
            </View>
          }
        >
          <View class="flex-row items-center gap-4 pt-2">
            <Image src={logo} fadeDuration={0} class="size-16" accessibilityLabel={t("about.icon", { name })} />
            <View class="gap-1">
              <Text class="text-[20px] font-bold text-foreground">{name}</Text>
              <If when={versionLabel()}>{(label) => <Text class="text-[14px] text-muted-foreground">{label()}</Text>}</If>
            </View>
          </View>
        </If>
        <ListSection>
          <If when={canUpdate()}>
            <ListItem
              title={t("update.title")}
              leading={<IconTile icon="refresh" color="green" />}
              trailing={
                <If when={appUpdateToOffer()}>
                  {(update) => <Badge label={update().version} variant="highlight" />}
                </If>
              }
              onPress={() => nav.push({ name: "app-update" })}
            />
            <Separator inset />
          </If>
          <ListItem
            title={t("about.licenses")}
            leading={<IconTile icon="list" color="gray" />}
            onPress={() => nav.push({ name: "licenses" })}
          />
        </ListSection>
      </PageBody>
    </Page>
  );
}
