import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { RecordingEpisode } from "./RecordingEpisode";
import { screenshotSize } from "./screenshotSize";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it.each(["chzzk", "soop", "youtube"] as const)("stops only the selected %s job after confirmation, resumes skipped channels", async provider => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const render = (status: string, count = 1, enabled = true) => act(() => {
    root.render(<RecordingEpisode provider={provider} channel="channel-1" job={status === "recording" ? "job-1" : null}
      enabled={enabled} count={count} status={status} />);
  });
  const click = () => act(async () => { el.querySelector("button")!.click(); });
  try {
    await render("waiting");
    expect(el.childElementCount).toBe(0);
    await render("recording", 2);
    expect(el.childElementCount).toBe(0);
    await render("recording");
    expect(el.textContent).toBe("이번만 중지");
    await click();
    expect(el.textContent).toBe("중지 확인");
    expect(invoke).not.toHaveBeenCalled();
    await click();
    expect(invoke).toHaveBeenCalledWith("live_recording_episode", {
      platform: provider, channel: "channel-1", job: "job-1", resume: false,
    });
    await render("skipped");
    expect(el.textContent).toBe("재개");
    await click();
    expect(invoke).toHaveBeenLastCalledWith("live_recording_episode", {
      platform: provider, channel: "channel-1", job: null, resume: true,
    });
    await render("skipped", 1, false);
    expect(el.childElementCount).toBe(0);
  } finally {
    act(() => root.unmount());
    el.remove();
  }
});

it("keeps small screenshot sizes visible in a caption", () => {
  expect(screenshotSize(990)).toBe("990 B");
  expect(screenshotSize(1024)).toBe("1 KB");
  expect(screenshotSize(26_458)).toBe("25.8 KB");
  expect(screenshotSize(1_050_000)).toBe("1 MB");
});
