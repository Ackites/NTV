// Playback sources: ordered instances with enable toggles, long-press reordering and add/edit actions.
import { OrderedToggleList } from "../components/OrderedToggleList";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { activate, allInstances, type Instance, moveInstance, setInstanceEnabled } from "../store/instances";
import { pluginById } from "../store/plugins";
import { needsLogin } from "../store/settings";
import { IconButton } from "../ui";

export function Sources() {
  const add = () => nav.push({ name: "source-add" });
  return (
    <OrderedToggleList
      title={t("mine.sources")}
      actions={
        <If when={allInstances().length > 0}>
          <IconButton icon="plus" variant="toolbar" label={t("playback.add_source")} onPress={add} />
        </If>
      }
      sectionTitle={t("sources.added_count", { count: allInstances().length })}
      items={allInstances()}
      keyOf={(i) => i.id}
      icon="server"
      activeColor="green"
      itemTitle={(i) => i.name}
      itemSubtitle={describe}
      enabled={(i) => i.enabled}
      warning={(i) => {
        if (activate(i) !== null) return null;
        const plugin = pluginById(i.plugin);
        return plugin && needsLogin(plugin) ? t("plugins.needs_login") : t("sources.unavailable");
      }}
      onToggle={(i, on) => setInstanceEnabled(i.id, on)}
      onMove={(i, move) => moveInstance(i.id, move)}
      onPress={(i) => nav.push({ name: "source-edit", id: i.id })}
      emptyTitle={t("sources.empty")}
      emptyActionLabel={t("playback.add_source")}
      onEmptyAction={add}
    />
  );
}

/** Caption: plugin name and first text/URL setting, or deleted-plugin notice. */
function describe(instance: Instance): string {
  const plugin = pluginById(instance.plugin);
  if (!plugin) return t("sources.plugin_deleted", { id: instance.plugin });
  const shown = plugin.manifest.fields.find((f) => f.kind === "text" || f.kind === "url");
  const value = shown ? instance.config[shown.name] : undefined;
  return value ? `${plugin.manifest.name} · ${value}` : plugin.manifest.name;
}
