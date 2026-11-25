import { Scroll, View } from "nsh";
import { nav } from "../nav";
import { allExtensions, isPrimary, missingEnv } from "../store/library";
import { Badge, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function Extensions() {
  return (
    <Page title="资料来源" onBack={() => nav.pop()}>
      <Scroll class="flex-1">
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <ListSection title="元数据扩展" footer="首页、榜单、搜索与影视资料来自正在使用的扩展；播放仍使用资源站。">
            <Each of={allExtensions()} key={(e) => e.manifest.id}>
              {(ext, index) => (
                <View>
                  <If when={index() > 0}>
                    <Separator inset />
                  </If>
                  <ListItem
                    title={ext().manifest.name}
                    subtitle={ext().manifest.description ?? undefined}
                    leading={<IconTile icon="film" color={isPrimary(ext()) ? "blue" : "gray"} />}
                    trailing={
                      <If
                        when={isPrimary(ext())}
                        else={
                          <If when={missingEnv(ext()).length > 0}>
                            <Badge label="需要配置" variant="warning" />
                          </If>
                        }
                      >
                        <Badge label="使用中" variant="highlight" />
                      </If>
                    }
                    onPress={() => nav.push({ name: "extension", id: ext().manifest.id })}
                  />
                </View>
              )}
            </Each>
          </ListSection>
        </View>
      </Scroll>
    </Page>
  );
}
