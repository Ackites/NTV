// About: the app's logo, name and version ("我的" → about), the open source licenses of what the app ships, and the attribution the TMDB
// API terms ask of apps using it (the built-in TMDB plugin). The version comes from nsh.json at build time (appInfo) rather than being
// maintained separately.
import { appInfo, Image, Text, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";
import { nav } from "../nav";
import { IconTile, ListItem, ListSection, Page, PageBody } from "../ui";

/** The version for humans, "版本 1.0.0" (the build number only tells the system which is newer and is not shown); empty when the build gives no version. */
export function versionLabel(): string {
  const { version } = appInfo();
  return version ? `版本 ${version}` : "";
}

export function About() {
  const name = appInfo().name ?? "NTV";
  return (
    <Page title="关于" onBack={() => nav.pop()}>
      <PageBody class="gap-8">
        <View class="items-center gap-3 pt-8">
          <Image src={logo} fadeDuration={0} class="h-24 w-24" accessibilityLabel={`${name} 图标`} />
          <Text class="text-[22px] font-bold text-foreground">{name}</Text>
          <If when={versionLabel()}>{(label) => <Text class="text-[15px] text-muted-foreground">{label()}</Text>}</If>
        </View>
        <ListSection>
          <ListItem
            title="开源许可"
            leading={<IconTile icon="list" color="gray" />}
            onPress={() => nav.push({ name: "licenses" })}
          />
        </ListSection>
        <Text class="px-1 text-center text-[13px] text-muted-foreground">本产品使用了 TMDB API，但未获得 TMDB 的认可或认证。</Text>
      </PageBody>
    </Page>
  );
}
