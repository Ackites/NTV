// About: the app's logo, name and version ("我的" → about). The version comes from nsh.json at build time (appInfo) rather than being maintained separately.
import { appInfo, Image, Text, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";
import { nav } from "../nav";
import { Page } from "../ui";

export function versionLabel(): string {
  const { version, build } = appInfo();
  if (!version) return "";
  return build === null ? `版本 ${version}` : `版本 ${version}（${build}）`;
}

export function About() {
  const name = appInfo().name ?? "NTV";
  return (
    <Page title="关于" onBack={() => nav.pop()}>
      <View class="flex-1 items-center gap-3 px-4 pt-12">
        <Image src={logo} fadeDuration={0} class="h-24 w-24" accessibilityLabel={`${name} 图标`} />
        <Text class="text-[22px] font-bold text-foreground">{name}</Text>
        <If when={versionLabel()}>{(label) => <Text class="text-[15px] text-muted-foreground">{label()}</Text>}</If>
      </View>
    </Page>
  );
}
