import { ipcMain } from "electron";
import { getSetupCounts, isCoreModulesDatabaseEmpty } from "../../lib/database/onboarding";

export function setupOnboardingHandlers(): void {
  ipcMain.handle("onboarding:getSetupCounts", async () => {
    try {
      return { success: true, counts: await getSetupCounts() };
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  });

  ipcMain.handle("onboarding:isCoreDatabaseEmpty", async () => {
    try {
      const isEmpty = await isCoreModulesDatabaseEmpty();
      return { success: true, isEmpty };
    } catch (e) {
      return {
        success: false,
        isEmpty: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  });
}
