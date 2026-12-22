import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { notifyAiSettings, overlapAi, saveImageBudget } from "./ai";
import { ToastStack } from "../app/ToastStack";
import { DownloadAiNotice } from "./DownloadAiNotice";
import { useDownloadAi } from "./useDownloadAi";

it("waits for idle, uses the saved budget once and revokes automatic work on opt out", async () => {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const downloads = vi.spyOn(overlapAi, "downloads").mockResolvedValue(null);
  const notify = vi.fn();
  function Test({ enabled, idle }: { enabled: boolean; idle: boolean }) {
    useDownloadAi(enabled, idle, "current", 0, notify);
    return null;
  }
  const render = async (enabled: boolean, idle: boolean) =>
    act(async () => root.render(<Test enabled={enabled} idle={idle} />));
  const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  try {
    saveImageBudget(12);
    await render(false, true); await tick(1200);
    await render(true, false); await tick(1200);
    await render(true, true); await tick(300);
    await render(true, false); await tick(1200);
    expect(downloads).not.toHaveBeenCalled();
    await render(true, true); await tick(1200);
    await render(true, true); await tick(1200);
    expect(downloads).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: "manual", images: 12 }));
    await render(false, true);
    expect(downloads).toHaveBeenLastCalledWith(null);
    expect(notify).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    window.localStorage.removeItem("atsumi.overlapAi.limits.v1");
    vi.restoreAllMocks(); vi.useRealTimers();
  }
});

it("shows a startup quote in the lower-right stack, refreshes on settings and answers exactly once", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const downloads = vi.spyOn(overlapAi, "downloads").mockResolvedValue(null)
    .mockResolvedValueOnce({ token: "first", usd: 1.000001 })
    .mockResolvedValueOnce({ token: "updated", usd: 1.25 })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ token: "later", usd: 2 });
  const notify = vi.fn();
  function Test({ inventory }: { inventory: string }) {
    const { quote, respond } = useDownloadAi(true, true, inventory, 0, notify);
    return <ToastStack><DownloadAiNotice quote={quote} respond={respond} /></ToastStack>;
  }
  const tick = () => act(async () => vi.advanceTimersByTimeAsync(1000));
  const show = async (inventory: string) => {
    await act(async () => root.render(<Test inventory={inventory} />));
    await tick();
  };
  const notice = () => host.querySelector(".app-toast-actions .download-ai-notice");
  try {
    await show("restored");
    expect(notice()?.textContent).toContain("$1.00 초과");
    await act(async () => { saveImageBudget(18); });
    await tick();
    expect(notice()?.textContent).toContain("$1.25");
    const approve = host.querySelector<HTMLButtonElement>("button.approve")!;
    await act(async () => { approve.click(); approve.click(); });
    expect(downloads).toHaveBeenCalledTimes(3);
    expect(downloads).toHaveBeenLastCalledWith(expect.objectContaining({ images: 18 }), { token: "updated", approve: true });
    expect(notice()).toBeNull();
    await show("new");
    await act(async () => { host.querySelector<HTMLButtonElement>("button:not(.approve)")!.click(); });
    expect(downloads).toHaveBeenLastCalledWith(expect.anything(), { token: "later", approve: false });
    expect(notice()).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    window.localStorage.removeItem("atsumi.overlapAi.limits.v1");
    vi.restoreAllMocks(); vi.useRealTimers();
  }
});

it("wakes after key registration and ignores a delayed quote after opt out", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  let finish!: (value: { token: string; usd: number }) => void;
  const pending = new Promise<{ token: string; usd: number }>(resolve => { finish = resolve; });
  const downloads = vi.spyOn(overlapAi, "downloads").mockResolvedValue(null)
    .mockRejectedValueOnce("API 키를 저장하면 새 판본의 자동 분석을 이어갑니다.")
    .mockReturnValueOnce(pending);
  const notify = vi.fn();
  function Test({ enabled }: { enabled: boolean }) {
    const { quote, respond } = useDownloadAi(enabled, true, "restored", 0, notify);
    return <DownloadAiNotice quote={quote} respond={respond} />;
  }
  const tick = () => act(async () => vi.advanceTimersByTimeAsync(1000));
  try {
    await act(async () => root.render(<Test enabled />));
    await tick();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("API 키"));
    await act(async () => notifyAiSettings("gpt-6.1-terra"));
    await tick();
    expect(downloads).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Test enabled={false} />));
    expect(downloads).toHaveBeenLastCalledWith(null);
    await act(async () => finish({ token: "expired", usd: 2 }));
    await tick();
    expect(host.querySelector("button")).toBeNull();
    expect(downloads).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks(); vi.useRealTimers();
  }
});
