// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useStableOnline } from "./online-grace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useStableOnline", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("shows offline immediately on initial render and recovers online immediately", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const Probe = ({ online }: { online: boolean }) => <span>{useStableOnline(online, 8000) ? "on" : "off"}</span>;

    act(() => root.render(<Probe online={false} />));
    expect(host.textContent).toBe("off");

    act(() => root.render(<Probe online={true} />));
    expect(host.textContent).toBe("on");
    act(() => root.unmount());
  });

  it("absorbs brief online -> offline flaps within graceMs and transitions offline after graceMs", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const Probe = ({ online }: { online: boolean }) => <span>{useStableOnline(online, 8000) ? "on" : "off"}</span>;

    act(() => root.render(<Probe online={true} />));
    expect(host.textContent).toBe("on");

    // Brief 3s drop: stays online without flashing offline.
    act(() => root.render(<Probe online={false} />));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(host.textContent).toBe("on");

    // Recovers within grace window: never flashed offline.
    act(() => root.render(<Probe online={true} />));
    act(() => { vi.advanceTimersByTime(10000); });
    expect(host.textContent).toBe("on");

    // Sustained drop past grace window: flips offline cleanly.
    act(() => root.render(<Probe online={false} />));
    act(() => { vi.advanceTimersByTime(7999); });
    expect(host.textContent).toBe("on");
    act(() => { vi.advanceTimersByTime(1); });
    expect(host.textContent).toBe("off");
    act(() => root.unmount());
  });
});
