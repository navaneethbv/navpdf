import { savePreferences } from "../../services/native";
import { useWorkspace } from "../../stores/workspace";
import type { Preferences } from "../../types/document";

/**
 * Changes some preferences, shows them at once and saves them with the others. A failed save is
 * reported and leaves the change in effect for this session.
 */
export async function updatePreferences(patch: Partial<Preferences>) {
  const local = useWorkspace.getState().local;
  const preferences = { ...local.preferences, ...patch };
  useWorkspace.getState().set({ local: { ...local, preferences } });
  try {
    await savePreferences(preferences);
  } catch {
    useWorkspace.getState().set({ error: "The setting could not be saved." });
  }
}
