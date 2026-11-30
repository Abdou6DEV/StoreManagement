import React, {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useState,
  ReactNode,
} from "react";
import type { TooltipContextType } from "../../types";

const TooltipContext = createContext<TooltipContextType | undefined>(undefined);

interface TooltipProviderProps {
  children: ReactNode;
}

export const TooltipProvider: React.FC<TooltipProviderProps> = ({
  children,
}) => {
  const [activeTooltipId, setActiveTooltipId] = useState<string | null>(null);
  const [dismissVersion, setDismissVersion] = useState(0);
  const [showTooltips, setShowTooltips] = useState<boolean>(() => {
    // Check localStorage first
    const savedTooltipPreference = localStorage.getItem("showTooltips");
    if (savedTooltipPreference !== null) {
      return savedTooltipPreference === "true";
    }

    // Default to true if no preference is saved
    return true;
  });

  const toggleTooltips = () => {
    setShowTooltips((prevShowTooltips) => !prevShowTooltips);
  };

  useEffect(() => {
    // Save to localStorage
    localStorage.setItem("showTooltips", showTooltips.toString());
  }, [showTooltips]);

  const dismissTooltips = useCallback(() => {
    setActiveTooltipId(null);
    setDismissVersion((version) => version + 1);
  }, []);

  const showTooltip = useCallback((id: string) => setActiveTooltipId(id), []);
  const hideTooltip = useCallback((id: string) => {
    setActiveTooltipId((activeId) => activeId === id ? null : activeId);
  }, []);

  useEffect(() => {
    if (!showTooltips) dismissTooltips();
  }, [showTooltips]);

  useEffect(() => {
    const handlePointerDown = () => dismissTooltips();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismissTooltips();
    };
    const handleViewportChange = () => dismissTooltips();
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") dismissTooltips();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("blur", handleViewportChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("blur", handleViewportChange);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  return (
    <TooltipContext.Provider value={{
      showTooltips,
      toggleTooltips,
      activeTooltipId,
      dismissVersion,
      showTooltip,
      hideTooltip,
    }}>
      {children}
    </TooltipContext.Provider>
  );
};

export const useTooltip = () => {
  const context = useContext(TooltipContext);
  if (context === undefined) {
    throw new Error("useTooltip must be used within a TooltipProvider");
  }
  return context;
};
