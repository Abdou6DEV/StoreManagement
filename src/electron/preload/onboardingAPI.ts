import { ipcRenderer } from "electron";

export const onboardingAPI = {
  getSetupCounts: () =>
    ipcRenderer.invoke("onboarding:getSetupCounts") as Promise<{
      success: boolean;
      counts?: {
        products: number;
        clients: number;
        bills: number;
        services: number;
        sales: number;
      };
      error?: string;
    }>,
  isCoreDatabaseEmpty: () =>
    ipcRenderer.invoke("onboarding:isCoreDatabaseEmpty") as Promise<{
      success: boolean;
      isEmpty?: boolean;
      error?: string;
    }>,
};
