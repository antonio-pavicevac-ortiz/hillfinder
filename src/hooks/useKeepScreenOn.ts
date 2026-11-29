import { Capacitor } from "@capacitor/core";
import { useEffect } from "react";

/**
 * Keeps the screen on while enabled. In a browser, location and voice can stop once the phone
 * locks. The iPhone app guides riders with the phone locked, so its screen is left alone.
 */
export function useKeepScreenOn(enabled: boolean) {
  useEffect(() => {
    if (!enabled || Capacitor.isNativePlatform() || !("wakeLock" in navigator)) return;

    let stopped = false;
    let requesting = false;
    let lock: WakeLockSentinel | null = null;

    async function request() {
      if (stopped || requesting || document.visibilityState !== "visible") return;
      if (lock && !lock.released) return;

      requesting = true;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (stopped) void next.release();
        else lock = next;
      } catch (err) {
        // The browser can refuse, such as on low battery; the ride goes on without it
        console.warn("[keepScreenOn]", err);
      } finally {
        requesting = false;
      }
    }

    // The browser lets go of the lock whenever the page is hidden
    document.addEventListener("visibilitychange", request);
    void request();

    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", request);
      void lock?.release();
    };
  }, [enabled]);
}
