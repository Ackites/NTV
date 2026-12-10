// Web resolvers: ordered resolver plugins with enable toggles and long-press priority reordering.
import { OrderedToggleList } from "../components/OrderedToggleList";
import { t } from "../lib/i18n";
import { describeHosts } from "../lib/plugin-source";
import { nav } from "../nav";
import { isResolverEnabled, moveResolver, orderedResolvers, setResolverEnabled } from "../store/resolvers";
import { isConfigured } from "../store/settings";

export function Resolvers() {
  return (
    <OrderedToggleList
      title={t("mine.resolvers")}
      items={orderedResolvers()}
      keyOf={(p) => p.manifest.id}
      icon="bolt"
      activeColor="orange"
      itemTitle={(p) => p.manifest.name}
      itemSubtitle={(p) => describeHosts(p.manifest.matches)}
      enabled={isResolverEnabled}
      warning={(p) => (isConfigured(p) ? null : t("plugins.needs_setup"))}
      onToggle={setResolverEnabled}
      onMove={moveResolver}
      onPress={(p) => nav.push({ name: "plugin", id: p.manifest.id })}
      emptyTitle={t("plugins.no_resolvers")}
      emptyActionLabel={t("plugins.add")}
      onEmptyAction={() => nav.push({ name: "plugin-add" })}
    />
  );
}
