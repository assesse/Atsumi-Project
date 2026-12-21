import {act} from "react";
import {createRoot, type Root} from "react-dom/client";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {MobileConnection} from "./MobileConnection";

const call = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: call, isTauri: () => true }));
const shared = {
  running: true, address: "192.168.1.30", devices: [], pending: [], accepting: false,
  startup: { enabled: false },
};
let root: Root;
let container: HTMLElement;
async function click(label: string) {
  const target = Array.from(container.querySelectorAll("button")).find(b => b.textContent === label);
  expect(target, label).toBeDefined();
  await act(async () => { target!.click(); });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue(shared);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(<MobileConnection active />); });
  expect(call).not.toHaveBeenCalled();
  await click("연결 관리");
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps polling until a phone collects the approval and then stops", async () => {
  const phone = { name: "시험 기기", id: "0123456789abcdeffedcba98" };
  call.mockResolvedValueOnce({...shared, accepting: true, pending: [{...phone, code: "018281"}]});
  await click("휴대폰 추가");
  expect(container.textContent).toContain("018 281");
  call.mockResolvedValueOnce({...shared, confirming: true});
  await click("승인");
  expect(call).toHaveBeenLastCalledWith("mobile_library_manage", {operation:"allow", id:phone.id});
  expect(container.textContent).toContain("연결을 확인");
  call.mockResolvedValueOnce({...shared, devices:[phone]});
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(container.textContent).toContain("등록된 휴대폰 1대");
  const count = call.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(call).toHaveBeenCalledTimes(count);
  await click("해제");
  expect(call).toHaveBeenCalledTimes(count);
  await click("취소");
  expect(call).toHaveBeenCalledTimes(count);
});

it("drops the one-use QR and cancels invitations when the panel is closed", async () => {
  call.mockResolvedValueOnce({...shared, accepting:true});
  await click("휴대폰 추가");
  const until = Date.now() + 120000;
  call.mockResolvedValueOnce({...shared, accepting:true, qr:"data:image/png;base64,AAAA", until, qrUntil:until});
  await click("QR 코드 보기");
  expect(container.querySelector("img")).not.toBeNull();
  await click("접기");
  expect(container.querySelector("img")).toBeNull();
  expect(call).toHaveBeenLastCalledWith("mobile_library_manage", {operation:"cancel", id:undefined});
});

it("does not enable sign-in sharing when starting a single session", async () => {
  call.mockResolvedValueOnce({...shared, running:false, address:null});
  await click("새로 고침");
  await click("공유 시작");
  expect(call).toHaveBeenLastCalledWith("mobile_library_manage", {operation:"start",id:undefined});
  expect(container.querySelector<HTMLInputElement>('[role="switch"]')?.checked).toBe(false);
});
