// Standalone headless test harness mounting BackupSync on rootStack
// so tests/backup-sync.test.tsx exercises the real UI tree before Wave 3 wires pages/routes.tsx.
import { effect, lifecycle, mount, signal, Storage, Text, View } from "nsh";
import { NavStack } from "nsh/base";
import { clearSyncPassphrase, maybeAutoSync } from "../lib/backup";
import { rootStack } from "../nav";
import { BackupSync } from "../pages/BackupSync";
import { followLanguage } from "../store/language";
import { syncConfigLoaded } from "../store/sync";
import { Page, ToastHost } from "../ui";

/** Optional storage key instructing the harness to reset the in-memory sync passphrase before mounting. */
export const RESET_PASSPHRASE_KEY = "__ntv_backup_test_reset_passphrase";
/** Optional storage key (`"nested"`) pushing BackupSync atop a root screen so tests can exercise back/unmount flush. */
export const NESTED_STACK_KEY = "__ntv_backup_test_nested";

function BackupSyncTestHarness() {
  followLanguage();
  const ready = signal(false);

  // Mirrors Wave 3 App.tsx wiring: trigger throttled opportunistic auto-sync on app active once hydrated.
  effect(() => {
    if (ready() && syncConfigLoaded() && lifecycle() === "active") {
      void maybeAutoSync();
    }
  });

  void Promise.all([Storage.getItem(RESET_PASSPHRASE_KEY), Storage.getItem(NESTED_STACK_KEY)])
    .then(([resetFlag, nestedFlag]) => {
      if (resetFlag !== "keep") clearSyncPassphrase();
      if (nestedFlag === "nested") {
        rootStack.setRoutes([{ name: "main" }, { name: "backup-sync" }]);
      } else {
        rootStack.setRoutes([{ name: "backup-sync" }]);
      }
    })
    .finally(() => ready.set(true));

  return (
    <View class="flex-1 bg-background">
      <If when={ready()}>
        <NavStack state={rootStack} class="flex-1">
          {(route) =>
            route.name === "backup-sync" ? (
              <BackupSync />
            ) : (
              <Page title="Root">
                <View class="flex-1 items-center justify-center">
                  <Text class="text-foreground">Root</Text>
                </View>
              </Page>
            )
          }
        </NavStack>
      </If>
      <ToastHost />
    </View>
  );
}

mount(BackupSyncTestHarness);
