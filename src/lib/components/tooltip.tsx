import React, { ReactNode, useState, useRef, useEffect, useId } from "react";
import { createPortal } from "react-dom";
import { cn } from "../utils";
import { useTooltip } from "../contexts/tooltipContext";

interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  className?: string;
  /** Classes for the hover target wrapper (default: inline-block) */
  triggerClassName?: string;
  delay?: number;
  position?: "top" | "bottom" | "left" | "right";
}

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  children,
  className,
  triggerClassName,
  delay = 200,
  position = "top",
}) => {
  const {
    showTooltips,
    activeTooltipId,
    dismissVersion,
    showTooltip,
    hideTooltip,
  } = useTooltip();
  const tooltipId = useId();
  const [visible, setVisible] = useState(false);
  const [tooltipCoords, setTooltipCoords] = useState({ x: -1000, y: -1000 });
  const timeoutRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const pointerHoveredRef = useRef(false);
  const keyboardFocusedRef = useRef(false);

  const clearPendingTimer = () => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  };

  const show = () => {
    if (!showTooltips) return;

    clearPendingTimer();
    updatePosition();

    const id = window.setTimeout(() => {
      timeoutRef.current = null;
      if (
        triggerRef.current?.isConnected &&
        (pointerHoveredRef.current || keyboardFocusedRef.current)
      ) {
        showTooltip(tooltipId);
        setVisible(true);
      }
    }, delay);
    timeoutRef.current = id;
  };

  const hide = () => {
    clearPendingTimer();
    setVisible(false);
    hideTooltip(tooltipId);
  };

  useEffect(() => {
    clearPendingTimer();
    setVisible(false);
  }, [dismissVersion]);

  useEffect(() => {
    if (activeTooltipId !== tooltipId) {
      clearPendingTimer();
      setVisible(false);
    }
  }, [activeTooltipId, tooltipId]);

  useEffect(() => {
    if (!showTooltips) {
      clearPendingTimer();
      setVisible(false);
    }
  }, [showTooltips]);

  useEffect(() => {
    return () => {
      clearPendingTimer();
      pointerHoveredRef.current = false;
      keyboardFocusedRef.current = false;
      hideTooltip(tooltipId);
    };
  }, [hideTooltip, tooltipId]);

  const updatePosition = () => {
    if (!triggerRef.current) return;

    const rect = triggerRef.current.getBoundingClientRect();
    const margin = 8;

    // Get the effective position considering RTL
    const isRTL = document.documentElement.getAttribute("dir") === "rtl";
    const effectivePosition =
      isRTL && (position === "left" || position === "right")
        ? position === "left"
          ? "right"
          : "left"
        : position;

    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;

    switch (effectivePosition) {
      case "top":
        y = rect.top - margin;
        break;
      case "bottom":
        y = rect.bottom + margin;
        break;
      case "left":
        x = rect.left - margin;
        break;
      case "right":
        x = rect.right + margin;
        break;
    }

    setTooltipCoords({ x, y });
  };

  return (
    <span
      ref={triggerRef}
      className={cn("relative", triggerClassName ?? "inline-block")}
      onPointerEnter={() => {
        pointerHoveredRef.current = true;
        show();
      }}
      onPointerLeave={() => {
        pointerHoveredRef.current = false;
        hide();
      }}
      onPointerDown={() => hide()}
      onFocus={() => {
        keyboardFocusedRef.current = true;
        show();
      }}
      onBlur={() => {
        keyboardFocusedRef.current = false;
        hide();
      }}
    >
      {children}
      {visible && activeTooltipId === tooltipId && createPortal(
        <div
          className={cn(
            "fixed z-[9999] px-2 py-1 rounded text-xs shadow-lg pointer-events-none",
            "bg-black text-white dark:bg-white dark:text-black",
            "opacity-0 scale-90 transition-all duration-200 ease-out",
            visible && "opacity-100 scale-100",
            "whitespace-nowrap",
            className,
          )}
          style={{
            left: `${tooltipCoords.x}px`,
            top: `${tooltipCoords.y}px`,
            transform: (() => {
              const isRTL =
                document.documentElement.getAttribute("dir") === "rtl";
              const effectivePosition =
                isRTL && (position === "left" || position === "right")
                  ? position === "left"
                    ? "right"
                    : "left"
                  : position;

              switch (effectivePosition) {
                case "top":
                  return "translate(-50%, -100%)";
                case "bottom":
                  return "translate(-50%, 0)";
                case "left":
                  return "translate(-100%, -50%)";
                case "right":
                  return "translate(0, -50%)";
                default:
                  return "translate(-50%, -100%)";
              }
            })(),
            visibility: visible ? "visible" : "hidden",
          }}
          role="tooltip"
        >
          {content}
        </div>,
        document.body,
      )}
    </span>
  );
};

export default Tooltip;

export type { TooltipProps };
