// Desktop search results route rendered inside `DesktopShell`'s `paneStack`:
// consumes the shell-owned `UnifiedSearch` via `DesktopSearchContext` so results persist when
// navigating into a `MediaDetail` and returning via the top-bar Back button, while exiting cleanly
// on Back, Escape, inline Clear, or sidebar root switches.
import { context } from "nsh";
import { SearchResults, type UnifiedSearch } from "../../components/SearchResults";
import { t } from "../../lib/i18n";
import { Centered, Empty, Page } from "../../ui";

export interface DesktopSearchEntry {
  key: string;
  search: UnifiedSearch;
}

export interface DesktopSearchContextValue {
  active: () => DesktopSearchEntry | null;
}

export const DesktopSearchContext = context<DesktopSearchContextValue | null>(null);

export function DesktopSearchPage() {
  const ctx = DesktopSearchContext();
  const entry = () => ctx?.active() ?? null;
  const activeSearch = () => {
    const current = entry();
    return current && current.search.keyword() ? [current] : [];
  };

  return (
    <Page title={t("main.search")} bar="standard">
      <If
        when={activeSearch().length > 0}
        else={
          <Centered>
            <Empty icon="search" title={t("search.title")} />
          </Centered>
        }
      >
        <Each of={activeSearch()} key={(item) => item.key}>
          {(item) => <SearchResults search={item().search} />}
        </Each>
      </If>
    </Page>
  );
}
