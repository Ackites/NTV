// Playback sources: the added instances in the order used for automatic matching, with a switch at the right enabling or disabling each (a disabled one keeping its settings and taking no part);
// a long press on a row changes the order (to the front, up, down), a tap opens the editing (name, switches and options, deletion) and adding is at the top right.
// An instance whose plugin is gone or whose required plugin settings are incomplete reads "不可用" and is skipped when looking for a source.
import { View } from "nsh";
import { type Move, moveLabel, movesAt } from "../lib/order";
import { nav } from "../nav";
import { activate, allInstances, type Instance, moveInstance, setInstanceEnabled } from "../store/instances";
import { needsLogin } from "../store/settings";
import { pluginById } from "../store/plugins";
import { Badge, Button, Centered, Empty, HoldMenu, IconButton, IconTile, ListItem, ListSection, Page, PageBody, Separator, Toggle } from "../ui";
import { t } from "../lib/i18n";

export function Sources() {
  const add = () => nav.push({ name: "source-add" });

  return (
    <Page title={t("mine.sources")} onBack={() => nav.pop()} actions={<IconButton icon="plus" variant="glass" label={t("playback.add_source")} onPress={add} />}>
      <View class="flex-1">
        <If
          when={allInstances().length > 0}
          else={
            <Centered>
              <Empty icon="server" title={t("sources.empty")}>
                <Button label={t("playback.add_source")} icon="plus" onPress={add} />
              </Empty>
            </Centered>
          }
        >
          <PageBody>
            <ListSection title={t("sources.added_count", { count: allInstances().length })}>
              <Each of={allInstances()} key={(i) => i.id}>
                {(instance, index) => (
                  <View>
                    <If when={index() > 0}>
                      <Separator inset />
                    </If>
                    <HoldMenu
                      actions={movesAt(index(), allInstances().length).map((m) => ({ id: m, label: moveLabel(m) }))}
                      onSelect={(move) => moveInstance(instance().id, move as Move)}
                    >
                      <InstanceRow instance={instance()} />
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

function InstanceRow(props: { instance: Instance }) {
  const usable = () => activate(props.instance) !== null;
  return (
    <ListItem
      title={props.instance.name}
      subtitle={describe(props.instance)}
      leading={<IconTile icon="server" color={usable() && props.instance.enabled ? "green" : "gray"} />}
      trailing={
        <View class="flex-row items-center gap-3">
          <If when={!usable()}>
            <Badge label={needsLoginOf(props.instance) ? t("plugins.needs_login") : t("sources.unavailable")} variant="warning" />
          </If>
          <Toggle
            checked={props.instance.enabled}
            onChange={(on) => setInstanceEnabled(props.instance.id, on)}
            label={t("common.enable_label", { name: props.instance.name })}
          />
        </View>
      }
      onPress={() => nav.push({ name: "source-edit", id: props.instance.id })}
      chevron={false}
    />
  );
}

/** It is unusable because the plugin level credentials are missing (before a QR code sign-in). */
function needsLoginOf(instance: Instance): boolean {
  const plugin = pluginById(instance.plugin);
  return !!plugin && needsLogin(plugin);
}

/** The caption: the plugin name and the first text or URL setting (an API address, say), stating it when the plugin is gone. */
function describe(instance: Instance): string {
  const plugin = pluginById(instance.plugin);
  if (!plugin) return t("sources.plugin_deleted", { id: instance.plugin });
  const shown = plugin.manifest.fields.find((f) => f.kind === "text" || f.kind === "url");
  const value = shown ? instance.config[shown.name] : undefined;
  return value ? `${plugin.manifest.name} · ${value}` : plugin.manifest.name;
}
