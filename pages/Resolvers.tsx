// Web resolving: the plugins providing it by priority (with several able to resolve one URL the earliest is used) and a switch at the right enabling or disabling each;
// a long press on a row changes the order and a tap opens the plugin page. A plugin with incomplete required settings reads "需要配置" and takes no part.
import { View } from "nsh";
import { type Move, moveLabel, movesAt } from "../lib/order";
import { describeHosts } from "../lib/plugin-source";
import { nav } from "../nav";
import type { Plugin } from "../store/plugins";
import { isResolverEnabled, moveResolver, orderedResolvers, setResolverEnabled } from "../store/resolvers";
import { isConfigured } from "../store/settings";
import { Badge, Button, Centered, Empty, HoldMenu, IconTile, ListItem, ListSection, Page, PageBody, Separator, Toggle } from "../ui";
import { t } from "../lib/i18n";

export function Resolvers() {
  return (
    <Page title={t("mine.resolvers")} onBack={() => nav.pop()}>
      <View class="flex-1">
        <If
          when={orderedResolvers().length > 0}
          else={
            <Centered>
              <Empty icon="bolt" title={t("plugins.no_resolvers")}>
                <Button label={t("plugins.add")} icon="plus" onPress={() => nav.push({ name: "plugin-add" })} />
              </Empty>
            </Centered>
          }
        >
          <PageBody>
            <ListSection>
              <Each of={orderedResolvers()} key={(p) => p.manifest.id}>
                {(plugin, index) => (
                  <View>
                    <If when={index() > 0}>
                      <Separator inset />
                    </If>
                    <HoldMenu
                      actions={movesAt(index(), orderedResolvers().length).map((m) => ({ id: m, label: moveLabel(m) }))}
                      onSelect={(move) => moveResolver(plugin(), move as Move)}
                    >
                      <ResolverRow plugin={plugin()} />
                    </HoldMenu>
                  </View>
                )}
              </Each>
            </ListSection>
          </PageBody>
        </If>
      </View>
    </Page>
  );
}

function ResolverRow(props: { plugin: Plugin }) {
  const enabled = () => isResolverEnabled(props.plugin);
  const configured = () => isConfigured(props.plugin);
  return (
    <ListItem
      title={props.plugin.manifest.name}
      subtitle={describeHosts(props.plugin.manifest.matches)}
      leading={<IconTile icon="bolt" color={enabled() && configured() ? "orange" : "gray"} />}
      trailing={
        <View class="flex-row items-center gap-3">
          <If when={!configured()}>
            <Badge label={t("plugins.needs_setup")} variant="warning" />
          </If>
          <Toggle
            checked={enabled()}
            onChange={(on) => setResolverEnabled(props.plugin, on)}
            label={t("common.enable_label", { name: props.plugin.manifest.name })}
          />
        </View>
      }
      onPress={() => nav.push({ name: "plugin", id: props.plugin.manifest.id })}
      chevron={false}
    />
  );
}
