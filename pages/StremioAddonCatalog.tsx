// Stremio addon directory page: queries addon_catalog resources from installed directory addons
// via Stremio.fetchAddonCatalog and offers one-tap routing to StremioInstall preview with installed state badges.
import { computed, resource, Scroll, signal, View } from "nsh";
import { Stremio, type StremioAddonDescriptor, type StremioManifest } from "ntv-native";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { nav } from "../nav";
import { addonByInstanceId, addonByTransportUrl, enabledStremioAddons } from "../store/stremio";
import {
  Artwork,
  Badge,
  Button,
  Centered,
  Chip,
  DividedList,
  Empty,
  IconButton,
  type IconName,
  IconTile,
  ListItem,
  ListSection,
  ListSkeleton,
  Page,
  PageBody,
} from "../ui";

const RESOURCE_ORDER = ["catalog", "meta", "stream", "subtitles", "addon_catalog"] as const;
type ResourceKey = (typeof RESOURCE_ORDER)[number];

interface DirectorySource {
  key: string;
  instanceId: string;
  addonName: string;
  transportUrl: string;
  type: string;
  catalogId: string;
  label: string;
}

let nextDirectoryTicket = 1;

function directoryKey(instanceId: string, type: string, catalogId: string): string {
  return `${instanceId}|${type}|${catalogId}`;
}

function resourceKeysOf(manifest: StremioManifest): ResourceKey[] {
  const present = new Set<string>();
  for (const spec of manifest.resources) present.add(spec.name);
  if (manifest.catalogs.length > 0) present.add("catalog");
  if (manifest.addonCatalogs.length > 0) present.add("addon_catalog");
  return RESOURCE_ORDER.filter((key) => present.has(key));
}

function resourceLabel(key: ResourceKey): string {
  switch (key) {
    case "catalog":
      return t("stremio.resource.catalog");
    case "meta":
      return t("stremio.resource.meta");
    case "stream":
      return t("stremio.resource.stream");
    case "subtitles":
      return t("stremio.resource.subtitles");
    case "addon_catalog":
      return t("stremio.resource.addonCatalog");
  }
}

function addonFallbackIcon(manifest: StremioManifest): IconName {
  const keys = resourceKeysOf(manifest);
  if (keys.includes("stream")) return "play";
  if (keys.includes("catalog")) return "film";
  if (keys.includes("subtitles")) return "list";
  return "grid";
}

function descriptorSubtitle(manifest: StremioManifest): string {
  const version = t("stremio.versionValue", { version: manifest.version });
  const resources = resourceKeysOf(manifest).map(resourceLabel).join(t("common.list_separator"));
  return resources ? `${version} · ${resources}` : version;
}

export function StremioAddonCatalog(props: {
  instanceId?: string;
  type?: string;
  catalogId?: string;
  title?: string;
}) {
  const sources = computed<DirectorySource[]>(() => {
    const out: DirectorySource[] = [];
    const seen = new Set<string>();

    const appendAddon = (instanceId: string, addonName: string, transportUrl: string, manifest: StremioManifest) => {
      for (const spec of manifest.addonCatalogs) {
        const key = directoryKey(instanceId, spec.type, spec.id);
        if (seen.has(key)) continue;
        seen.add(key);
        const label = spec.name?.trim() || `${addonName} · ${spec.id}`;
        out.push({
          key,
          instanceId,
          addonName,
          transportUrl,
          type: spec.type,
          catalogId: spec.id,
          label,
        });
      }
    };

    for (const addon of enabledStremioAddons()) {
      appendAddon(addon.instanceId, addon.manifest.name, addon.transportUrl, addon.manifest);
    }

    // If opened directly for an explicit route target not yet in the enabled list, resolve it cleanly.
    if (props.instanceId) {
      const explicit = addonByInstanceId(props.instanceId);
      if (explicit) {
        if (props.type && props.catalogId) {
          const key = directoryKey(explicit.instanceId, props.type, props.catalogId);
          if (!seen.has(key)) {
            seen.add(key);
            out.unshift({
              key,
              instanceId: explicit.instanceId,
              addonName: explicit.manifest.name,
              transportUrl: explicit.transportUrl,
              type: props.type,
              catalogId: props.catalogId,
              label: props.title?.trim() || explicit.manifest.name,
            });
          }
        } else {
          appendAddon(explicit.instanceId, explicit.manifest.name, explicit.transportUrl, explicit.manifest);
        }
      }
    }

    return out;
  });

  const preferredKey = () => {
    if (props.instanceId && props.type && props.catalogId) {
      return directoryKey(props.instanceId, props.type, props.catalogId);
    }
    return null;
  };

  const pickedKey = signal<string | null>(null);

  const activeSource = computed<DirectorySource | null>(() => {
    const list = sources();
    if (list.length === 0) return null;
    const explicit = pickedKey() ?? preferredKey();
    if (explicit) {
      const match = list.find((s) => s.key === explicit);
      if (match) return match;
    }
    if (props.instanceId) {
      const byAddon = list.find((s) => s.instanceId === props.instanceId);
      if (byAddon) return byAddon;
    }
    return list[0];
  });

  const descriptors = resource(
    () => activeSource(),
    async (src, { signal: abort }) => {
      const token = `stremio-dir-${nextDirectoryTicket++}`;
      const onAbort = () => Stremio.cancel(token);
      abort.addEventListener("abort", onAbort, { once: true });
      try {
        return await Stremio.fetchAddonCatalog(
          {
            transportUrl: src.transportUrl,
            type: src.type,
            id: src.catalogId,
          },
          token,
        );
      } finally {
        abort.removeEventListener("abort", onAbort);
      }
    },
  );

  const pageTitle = () => props.title?.trim() || t("stremio.addonDirectory");

  return (
    <Page
      title={pageTitle()}
      onBack={() => nav.pop()}
      actions={
        <IconButton
          icon="plus"
          variant="glass"
          label={t("stremio.installTitle")}
          onPress={() => nav.push({ name: "stremio-install" })}
        />
      }
    >
      <If
        when={sources().length > 0}
        else={
          <Centered>
            <Empty icon="grid" title={t("stremio.noDirectories")}>
              <Button
                label={t("stremio.install")}
                icon="plus"
                onPress={() => nav.push({ name: "stremio-install" })}
              />
            </Empty>
          </Centered>
        }
      >
        <PageBody>
          <If when={sources().length > 1}>
            <Scroll horizontal scrollbar={false} class="-mx-4" contentClass="flex-row gap-2 px-4">
              <Each of={sources()} key={(s) => s.key}>
                {(src) => (
                  <Chip
                    label={src().label}
                    selected={activeSource()?.key === src().key}
                    onPress={() => pickedKey.set(src().key)}
                  />
                )}
              </Each>
            </Scroll>
          </If>

          <If
            when={!descriptors.error()}
            else={
              <Empty
                icon="alert"
                title={t("common.load_failed")}
                description={errorMessage(descriptors.error())}
              >
                <Button
                  label={t("stremio.retry")}
                  icon="refresh"
                  variant="secondary"
                  onPress={() => descriptors.refetch()}
                />
              </Empty>
            }
          >
            <If when={descriptors()} else={<ListSkeleton rows={5} leading title />}>
              {(items) => (
                <If
                  when={items().length > 0}
                  else={<Empty icon="grid" title={t("stremio.noItems")} />}
                >
                  <ListSection title={tn("stremio.addonCount", items().length)}>
                    <DividedList each={items()} key={(d) => d.transportUrl} inset>
                      {(entry) => <DirectoryAddonRow entry={entry()} />}
                    </DividedList>
                  </ListSection>
                </If>
              )}
            </If>
          </If>
        </PageBody>
      </If>
    </Page>
  );
}

function DirectoryAddonRow(props: { entry: StremioAddonDescriptor }) {
  const logoFailed = signal(false);
  const manifest = () => props.entry.manifest;
  const installed = () => addonByTransportUrl(props.entry.transportUrl) !== null;

  return (
    <ListItem
      title={manifest().name}
      subtitle={descriptorSubtitle(manifest())}
      leading={
        <If
          when={manifest().logo && !logoFailed()}
          else={
            <IconTile
              icon={addonFallbackIcon(manifest())}
              color={installed() ? "green" : "blue"}
            />
          }
        >
          <Artwork
            src={manifest().logo}
            fit="contain"
            onError={() => logoFailed.set(true)}
            class="size-7 rounded-[7px] bg-secondary"
          />
        </If>
      }
      trailing={
        <View class="flex-row items-center gap-1.5">
          <If when={manifest().behaviorHints.p2p}>
            <Badge label={t("stremio.p2pBadge")} variant="warning" />
          </If>
          <If when={manifest().behaviorHints.adult}>
            <Badge label={t("stremio.adultBadge")} variant="danger" />
          </If>
          <If when={installed()}>
            <Badge label={t("stremio.installed")} variant="highlight" />
          </If>
        </View>
      }
      onPress={() => nav.push({ name: "stremio-install", url: props.entry.transportUrl })}
    />
  );
}
