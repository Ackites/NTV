// In-app Stremio hosted configuration page: renders an addon's /configure URL in NSH <WebView>,
// intercepts stremio:// and */manifest.json redirects or clicks -> hands off to StremioInstall,
// and exposes toolbar controls to reload or open in the system browser.
import { openUrl, signal, View, WebView, type WebViewRef } from "nsh";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { Button, Centered, Empty, IconButton, Page, pageSignal, Spinner } from "../ui";

/** Reports whether `rawUrl` is an absolute `http://` or `https://` URL with a non-empty hostname. */
function isHttpUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
  } catch {
    return false;
  }
}

/**
 * Returns `candidate` if it is a valid `http(s)` URL; otherwise falls back to `fallback`.
 * Prevents WebView error pages (`about:blank`, `chrome-error://chromewebdata/`) from hijacking external browser launch.
 */
export function safeExternalHttpUrl(candidate: string | null | undefined, fallback: string): string {
  return isHttpUrl(candidate) ? candidate!.trim() : fallback.trim();
}

/**
 * Extracts a Stremio addon install URL from a navigation target or link href:
 * - `stremio://...` custom scheme URLs
 * - `http(s)://.../manifest.json` manifest endpoints
 * - Stremio Web handoff links (`https://web.stremio.com/#/addons?addon=<encodedUrl>`)
 * Returns null for ordinary web pages, `/configure` URLs, or unsafe schemes.
 */
export function extractAddonInstallUrl(rawUrl: string, depth = 0): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || depth > 1) return null;

  if (trimmed.toLowerCase().startsWith("stremio://")) {
    const rest = trimmed.slice("stremio://".length);
    return rest && !rest.startsWith("/") ? trimmed : null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  if (parsed.pathname.toLowerCase().endsWith("/manifest.json")) {
    return trimmed;
  }

  // Handle Stremio Web handoff buttons (`https://web.stremio.com/#/addons?addon=...`).
  const host = parsed.hostname.toLowerCase();
  if (host === "web.stremio.com" || host === "app.strem.io") {
    const directAddon = parsed.searchParams.get("addon");
    if (directAddon) return extractAddonInstallUrl(directAddon, depth + 1);
    const hash = parsed.hash;
    const queryStart = hash.indexOf("?");
    if (queryStart >= 0) {
      const hashParams = new URLSearchParams(hash.slice(queryStart + 1));
      const nestedAddon = hashParams.get("addon");
      if (nestedAddon) return extractAddonInstallUrl(nestedAddon, depth + 1);
    }
  }

  return null;
}

/** Parses a `window.nsh.postMessage` payload posted by our click/window.open bridge script. */
export function parseConfigureBridgeMessage(data: string): string | null {
  const trimmed = data.trim();
  if (!trimmed) return null;
  const direct = extractAddonInstallUrl(trimmed);
  if (direct) return direct;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; url?: unknown };
    if (parsed && parsed.type === "stremio-install" && typeof parsed.url === "string") {
      return extractAddonInstallUrl(parsed.url);
    }
  } catch {
    // Non-JSON messages from the hosted page are ignored.
  }
  return null;
}

/**
 * Injected before page scripts so clicks on `stremio://` links, `/manifest.json` links,
 * and `window.open("stremio://...")` calls hand off immediately even when WebView suppresses custom schemes.
 */
const CONFIGURE_BRIDGE_SCRIPT = `(function(){
  if (window.__ntvStremioBridge) return;
  window.__ntvStremioBridge = true;
  function matchUrl(href) {
    if (!href || typeof href !== "string") return null;
    var s = href.trim();
    if (/^stremio:\\/\\//i.test(s)) return s;
    try {
      var u = new URL(s, window.location.href);
      if ((u.protocol === "http:" || u.protocol === "https:") && /\\/manifest\\.json$/i.test(u.pathname)) return u.href;
      if ((u.hostname === "web.stremio.com" || u.hostname === "app.strem.io") && /[?&#]addon=/.test(u.href)) return u.href;
    } catch (_) {}
    return null;
  }
  function emit(url) {
    if (window.nsh && typeof window.nsh.postMessage === "function") {
      window.nsh.postMessage(JSON.stringify({ type: "stremio-install", url: url }));
      return true;
    }
    return false;
  }
  document.addEventListener("click", function(ev) {
    var el = ev.target;
    while (el && el.tagName !== "A") el = el.parentElement;
    if (!el) return;
    var href = el.getAttribute("href") || el.href || "";
    var matched = matchUrl(href);
    if (matched && emit(matched)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  var origOpen = window.open;
  window.open = function(url) {
    var matched = typeof url === "string" ? matchUrl(url) : null;
    if (matched && emit(matched)) return null;
    return origOpen ? origOpen.apply(this, arguments) : null;
  };
})();`;

export function StremioConfigureWeb(props: { url: string; instanceId?: string; title?: string }) {
  let webRef: WebViewRef | undefined;
  let intercepted = false;

  const currentUrl = signal(props.url);
  const loadedTitle = signal<string | null>(null);
  const loading = signal(true);
  const webError = signal<string | null>(null);
  const webAvailable = signal(true);
  const sig = pageSignal();

  void WebView.available()
    .then((ok) => {
      if (!sig.aborted) webAvailable.set(ok);
    })
    .catch(() => {
      if (!sig.aborted) webAvailable.set(false);
    });

  const maybeIntercept = (candidate: string | null | undefined): boolean => {
    if (intercepted || !candidate) return intercepted;
    const detected = extractAddonInstallUrl(candidate);
    if (!detected) return false;
    intercepted = true;
    webRef?.stopLoading();
    nav.replace({
      name: "stremio-install",
      url: detected,
      instanceId: props.instanceId,
    });
    return true;
  };

  const openInBrowser = async () => {
    const target = safeExternalHttpUrl(currentUrl(), props.url);
    try {
      const res = await openUrl(target);
      if (!sig.aborted && !res.opened) {
        webError.set(t("stremio.externalFailed"));
      }
    } catch (err) {
      if (!sig.aborted) webError.set(errorMessage(err));
    }
  };

  const retry = () => {
    webError.set(null);
    loading.set(true);
    webRef?.reload();
  };

  const title = () => props.title?.trim() || loadedTitle() || t("stremio.configureWeb");

  return (
    <Page
      title={title()}
      onBack={() => nav.pop()}
      actions={
        <>
          <IconButton
            icon="refresh"
            variant="glass"
            label={t("stremio.refresh")}
            onPress={retry}
          />
          <IconButton
            icon="globe"
            variant="glass"
            label={t("stremio.openInBrowser")}
            onPress={() => void openInBrowser()}
          />
        </>
      }
    >
      <View class="flex-1 bg-background">
        <If
          when={webAvailable()}
          else={
            <Centered>
              <Empty icon="globe" title={t("stremio.configureWeb")}>
                <Button
                  label={t("stremio.openInBrowser")}
                  icon="globe"
                  onPress={() => void openInBrowser()}
                />
              </Empty>
            </Centered>
          }
        >
          <If
            when={!webError()}
            else={
              <Centered>
                <Empty icon="alert" title={t("common.load_failed")} description={webError() ?? undefined}>
                  <View class="flex-row gap-3">
                    <Button label={t("stremio.retry")} icon="refresh" variant="secondary" onPress={retry} />
                    <Button
                      label={t("stremio.openInBrowser")}
                      icon="globe"
                      onPress={() => void openInBrowser()}
                    />
                  </View>
                </Empty>
              </Centered>
            }
          >
            <View class="relative flex-1">
              <WebView
                ref={(node) => {
                  webRef = node;
                }}
                src={props.url}
                javaScriptEnabled
                injectedJavaScriptBeforeContentLoaded={CONFIGURE_BRIDGE_SCRIPT}
                onLoadStart={(e) => {
                  if (maybeIntercept(e.url)) return;
                  if (isHttpUrl(e.url)) currentUrl.set(e.url.trim());
                  loading.set(true);
                  webError.set(null);
                }}
                onNavigationStateChange={(e) => {
                  if (maybeIntercept(e.url)) return;
                  if (isHttpUrl(e.url)) currentUrl.set(e.url.trim());
                  if (e.title) loadedTitle.set(e.title);
                  loading.set(e.loading);
                }}
                onLoad={(e) => {
                  if (maybeIntercept(e.url)) return;
                  if (isHttpUrl(e.url)) currentUrl.set(e.url.trim());
                  if (e.title) loadedTitle.set(e.title);
                  loading.set(false);
                }}
                onMessage={(e) => {
                  const detected = parseConfigureBridgeMessage(e.data);
                  if (detected) maybeIntercept(detected);
                }}
                onError={(e) => {
                  if (intercepted) return;
                  loading.set(false);
                  if (e.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
                    webAvailable.set(false);
                    return;
                  }
                  webError.set(e.message);
                }}
                class="flex-1 bg-background"
              />
              <If when={loading()}>
                <View
                  class="absolute inset-0 items-center justify-center bg-background/60"
                  style={{ pointerEvents: "none" }}
                >
                  <Spinner />
                </View>
              </If>
            </View>
          </If>
        </If>
      </View>
    </Page>
  );
}
