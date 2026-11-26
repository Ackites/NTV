import { Scroll, View } from "nsh";
import { nav } from "../nav";
import { allExtensions, type Extension, isPrimary, missingEnv, subscribedExtensions } from "../store/library";
import { subscriptionByUrl } from "../store/subscriptions";
import { Badge, Button, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function Extensions() {
  const builtins = () => allExtensions().filter((e) => !e.url);
  return (
    <Page title="资料来源" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <ListSection title="内置" footer="首页、榜单、搜索与影视资料来自正在使用的扩展；播放仍使用资源站。">
            <ExtensionRows extensions={builtins()} />
          </ListSection>
          <If when={subscribedExtensions().length > 0}>
            <ListSection title="已订阅">
              <ExtensionRows extensions={subscribedExtensions()} />
            </ListSection>
          </If>
          <Button
            label="添加扩展"
            icon="plus"
            variant="secondary"
            size="lg"
            class="self-stretch"
            onPress={() => nav.push({ name: "extension-add" })}
          />
        </View>
      </Scroll>
    </Page>
  );
}

function ExtensionRows(props: { extensions: Extension[] }) {
  return (
    <Each of={props.extensions} key={(e) => e.manifest.id}>
      {(ext, index) => (
        <View>
          <If when={index() > 0}>
            <Separator inset />
          </If>
          <ListItem
            title={ext().manifest.name}
            subtitle={ext().manifest.description ?? undefined}
            leading={<IconTile icon="film" color={isPrimary(ext()) ? "blue" : "gray"} />}
            trailing={<ExtensionBadge ext={ext()} />}
            onPress={() => nav.push({ name: "extension", id: ext().manifest.id })}
          />
        </View>
      )}
    </Each>
  );
}

/** The state badge: in use > needs configuring > has an update waiting. */
function ExtensionBadge(props: { ext: Extension }) {
  const pending = () => (props.ext.url ? (subscriptionByUrl(props.ext.url)?.pendingVersion ?? null) : null);
  return (
    <If
      when={isPrimary(props.ext)}
      else={
        <If when={missingEnv(props.ext).length > 0} else={<If when={pending() !== null}><Badge label="有更新" /></If>}>
          <Badge label="需要配置" variant="warning" />
        </If>
      }
    >
      <Badge label="使用中" variant="highlight" />
    </If>
  );
}
