// The system dialog, confirming a destructive or irreversible action.
import { AlertDialog } from "nsh/base";
import { t } from "../lib/i18n";

/** Shows a confirmation box, returning true when the user taps the confirm button. */
export async function confirm(options: {
  title: string;
  /** The explanation under the title. */
  description?: string;
  confirmLabel: string;
  destructive?: boolean;
}): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: options.title,
    description: options.description,
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      options.destructive
        ? { id: "confirm", label: options.confirmLabel, role: "destructive" }
        : { id: "confirm", label: options.confirmLabel },
    ],
  });
  return action === "confirm";
}
