//! Prevent unwanted CHZZK pauses on earphone disconnect or Bluetooth multipoint
//! focus switches while allowing explicit player clicks and keyboard/mouse media
//! keys (including from the background). Automatically mutes CHZZK live viewers
//! on audio output disconnect/switch or blocked Bluetooth AVRCP pause and keeps
//! mute engaged across reconnects until the user unmutes.

use super::*;
use std::{
    collections::HashSet,
    sync::OnceLock,
};

const BT_PAUSE_SUPPRESS_MS: u64 = 450;
const AUDIO_CHANGE_SUPPRESS_MS: u64 = 1_500;
const RAW_DEDUPE_WINDOW_MS: u64 = 180;
const TOGGLE_DEBOUNCE_MS: u64 = 140;
const AUTO_MUTE_DEBOUNCE_MS: u64 = 250;

static GUARD_NONCE: OnceLock<String> = OnceLock::new();

pub(super) fn process_nonce() -> &'static str {
    GUARD_NONCE
        .get_or_init(|| uuid::Uuid::new_v4().simple().to_string())
        .as_str()
}

pub(super) fn initialization_script() -> String {
    format!(
        "({})({});",
        include_str!("browser_media_guard.js"),
        serde_json::json!(process_nonce())
    )
}

pub(super) fn dispatch_script(action: &str) -> String {
    format!(
        "window.dispatchEvent(new CustomEvent('atsumi-media-guard',{{detail:{{nonce:{},action:{}}}}}));",
        serde_json::json!(process_nonce()),
        serde_json::json!(action)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DeviceOrigin {
    BluetoothAudioAvrcp,
    KeyboardOrMouse,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MediaKeyAction {
    PlayPause,
    Pause,
    Stop,
    Play,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GuardDirective {
    None,
    TogglePause,
    AutoMute(&'static str),
}

fn is_bluetooth_device_path(lower: &str) -> bool {
    lower.contains("bthenum") || lower.contains("bthle") || lower.contains("bthhfenum")
}

/// Extract a 12-hex Bluetooth MAC address from a Windows Bluetooth device path
/// or PnP instance ID (e.g. `BTHENUM\...&AABBCCDDEEFF_C00000000`).
pub(crate) fn extract_bt_mac(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    if !is_bluetooth_device_path(&lower) {
        return None;
    }
    let mut best: Option<String> = None;
    for token in text.split(|c: char| !c.is_ascii_hexdigit()) {
        if token.len() == 12 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
            let upper = token.to_ascii_uppercase();
            if upper != "000000000000" && upper != "FFFFFFFFFFFF" {
                best = Some(upper);
            }
        }
    }
    best
}

/// Classify a Windows Raw Input HID/Keyboard device path as a Bluetooth audio
/// AVRCP endpoint vs a keyboard/mouse input device.
pub(crate) fn classify_raw_input_device(
    device_path: &str,
    bt_audio_macs: &HashSet<String>,
) -> DeviceOrigin {
    let lower = device_path.to_ascii_lowercase();
    const BT_AUDIO_TOKENS: &[&str] = &[
        "0000110e", // AVRCP
        "0000110c", // AVRCP Target
        "0000110f", // AVRCP Controller
        "avrcp",
        "bthhfenum", // Hands-Free Profile enumerator
        "0000111e",  // HFP
        "00001108",  // HSP
        "0000110b",  // A2DP Sink
        "0000110a",  // A2DP Source
        "0000110d",  // Advanced Audio Distribution
    ];
    if BT_AUDIO_TOKENS.iter().any(|token| lower.contains(token)) {
        return DeviceOrigin::BluetoothAudioAvrcp;
    }
    if let Some(mac) = extract_bt_mac(device_path) {
        if bt_audio_macs.contains(&mac) {
            return DeviceOrigin::BluetoothAudioAvrcp;
        }
    }
    DeviceOrigin::KeyboardOrMouse
}

#[derive(Default, Debug)]
pub(crate) struct MediaEventArbiter {
    last_bt_pause_ms: Option<u64>,
    last_audio_change_ms: Option<u64>,
    last_raw_user_media_ms: Option<u64>,
    last_toggle_ms: Option<u64>,
    last_auto_mute_ms: Option<u64>,
}

impl MediaEventArbiter {
    fn within(previous: Option<u64>, now_ms: u64, window_ms: u64) -> bool {
        previous.is_some_and(|at| now_ms.saturating_sub(at) <= window_ms)
    }

    fn emit_auto_mute(&mut self, now_ms: u64, reason: &'static str) -> GuardDirective {
        if Self::within(self.last_auto_mute_ms, now_ms, AUTO_MUTE_DEBOUNCE_MS) {
            return GuardDirective::None;
        }
        self.last_auto_mute_ms = Some(now_ms);
        GuardDirective::AutoMute(reason)
    }

    pub(crate) fn on_audio_disconnect(
        &mut self,
        now_ms: u64,
        reason: &'static str,
    ) -> GuardDirective {
        self.last_audio_change_ms = Some(now_ms);
        self.emit_auto_mute(now_ms, reason)
    }

    pub(crate) fn on_raw_input(
        &mut self,
        origin: DeviceOrigin,
        action: MediaKeyAction,
        now_ms: u64,
    ) -> GuardDirective {
        match origin {
            DeviceOrigin::BluetoothAudioAvrcp => match action {
                MediaKeyAction::Pause | MediaKeyAction::PlayPause | MediaKeyAction::Stop => {
                    self.last_bt_pause_ms = Some(now_ms);
                    self.emit_auto_mute(now_ms, "bluetooth_avrcp_pause")
                }
                MediaKeyAction::Play => GuardDirective::None,
            },
            DeviceOrigin::KeyboardOrMouse => match action {
                MediaKeyAction::PlayPause | MediaKeyAction::Pause | MediaKeyAction::Stop => {
                    if Self::within(self.last_bt_pause_ms, now_ms, BT_PAUSE_SUPPRESS_MS)
                        || Self::within(self.last_audio_change_ms, now_ms, AUDIO_CHANGE_SUPPRESS_MS)
                    {
                        return GuardDirective::None;
                    }
                    self.last_raw_user_media_ms = Some(now_ms);
                    if Self::within(self.last_toggle_ms, now_ms, TOGGLE_DEBOUNCE_MS) {
                        return GuardDirective::None;
                    }
                    self.last_toggle_ms = Some(now_ms);
                    GuardDirective::TogglePause
                }
                MediaKeyAction::Play => GuardDirective::None,
            },
        }
    }

    pub(crate) fn on_deferred_ll_key(&mut self, now_ms: u64) -> GuardDirective {
        if Self::within(self.last_raw_user_media_ms, now_ms, RAW_DEDUPE_WINDOW_MS)
            || Self::within(self.last_bt_pause_ms, now_ms, BT_PAUSE_SUPPRESS_MS)
            || Self::within(self.last_audio_change_ms, now_ms, AUDIO_CHANGE_SUPPRESS_MS)
            || Self::within(self.last_toggle_ms, now_ms, TOGGLE_DEBOUNCE_MS)
        {
            return GuardDirective::None;
        }
        self.last_toggle_ms = Some(now_ms);
        GuardDirective::TogglePause
    }
}

fn apply_directive(app: &AppHandle, directive: GuardDirective) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok(browser) = state.official_browser() else {
        return;
    };
    match directive {
        GuardDirective::None => {}
        GuardDirective::TogglePause => browser.dispatch_media_guard_toggle_pause(app),
        GuardDirective::AutoMute(reason) => browser.dispatch_media_guard_auto_mute(app, reason),
    }
}

impl OfficialBrowser {
    /// Visible, non-suspended live video WebViews currently presented to the user.
    /// Background auto-recording receivers, tray-hidden panes, and privacy mode
    /// panes are excluded.
    fn visible_live_video_labels(&self, prefer_audio_owner: bool) -> Vec<String> {
        if self.multiview_active() {
            return self.inner.multiview.visible_video_labels(prefer_audio_owner);
        }
        let Ok(state) = self.inner.view.lock() else {
            return Vec::new();
        };
        if state.open && state.viewport.visible && !state.viewport.suspend_audio {
            vec![WINDOW_LABEL.to_owned()]
        } else {
            Vec::new()
        }
    }

    pub(super) fn dispatch_media_guard_toggle_pause(&self, app: &AppHandle) {
        let labels = self.visible_live_video_labels(true);
        if labels.is_empty() {
            return;
        }
        let script = dispatch_script("toggle_pause");
        for label in labels {
            if let Some(view) = app.get_webview(&label) {
                let _ = view.eval(&script);
            }
        }
    }

    pub(super) fn dispatch_media_guard_auto_mute(&self, app: &AppHandle, reason: &'static str) {
        let labels = self.visible_live_video_labels(false);
        if labels.is_empty() {
            return;
        }
        let script = dispatch_script("auto_mute");
        let mut applied = 0usize;
        for label in labels {
            if let Some(view) = app.get_webview(&label) {
                if view.eval(&script).is_ok() {
                    applied += 1;
                }
            }
        }
        if applied > 0 {
            tracing::info!(
                diag_stage = "chzzk_media_guard_auto_mute",
                reason,
                panes = applied,
                "auto-muted CHZZK live player after audio disconnect or Bluetooth pause"
            );
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        collections::HashMap,
        ffi::c_void,
        mem::size_of,
        sync::atomic::{AtomicIsize, Ordering as AtomicOrdering},
    };
    use windows::{
        core::{implement, w, GUID, PCWSTR, PWSTR},
        Win32::{
            Devices::HumanInterfaceDevice::{
                HidP_GetUsages, HidP_Input, HIDP_STATUS_SUCCESS, PHIDP_PREPARSED_DATA,
            },
            Foundation::{HANDLE, HWND, LPARAM, LRESULT, PROPERTYKEY, WPARAM},
            Media::Audio::{
                eConsole, eMultimedia, eRender, EDataFlow, ERole, IMMDevice, IMMDeviceEnumerator,
                IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator,
                DEVICE_STATE, DEVICE_STATE_ACTIVE,
            },
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                    CLSCTX_ALL, COINIT_APARTMENTTHREADED, STGM_READ,
                },
                LibraryLoader::GetModuleHandleW,
            },
            UI::{
                Input::{
                    GetRawInputData, GetRawInputDeviceInfoW, RegisterRawInputDevices, HRAWINPUT,
                    RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RIDI_DEVICENAME,
                    RIDI_PREPARSEDDATA, RID_INPUT, RIM_TYPEHID, RIM_TYPEKEYBOARD,
                },
                Input::KeyboardAndMouse::{VK_MEDIA_PLAY_PAUSE, VK_MEDIA_STOP},
                WindowsAndMessaging::{
                    CallNextHookEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
                    DispatchMessageW, GetMessageW, KillTimer, PostMessageW, RegisterClassW,
                    SetTimer, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx,
                    HHOOK, HWND_MESSAGE, KBDLLHOOKSTRUCT, MSG, RI_KEY_BREAK, WH_KEYBOARD_LL,
                    WM_APP, WM_INPUT, WM_KEYDOWN, WM_QUIT, WM_SYSKEYDOWN, WM_TIMER, WNDCLASSW,
                },
            },
        },
    };

    const WM_LL_MEDIA_KEY: u32 = WM_APP + 11;
    const WM_AUDIO_EVENT: u32 = WM_APP + 12;
    const TIMER_DEFER_LL_KEY: usize = 1;
    const DEFER_LL_KEY_MS: u32 = 25;

    const USAGE_PAGE_GENERIC_DESKTOP: u16 = 0x01;
    const USAGE_KEYBOARD: u16 = 0x06;
    const USAGE_PAGE_CONSUMER: u16 = 0x0C;
    const USAGE_CONSUMER_CONTROL: u16 = 0x01;
    const CONSUMER_PLAY: u16 = 0x00B0;
    const CONSUMER_PAUSE: u16 = 0x00B1;
    const CONSUMER_STOP: u16 = 0x00B7;
    const CONSUMER_PLAY_PAUSE: u16 = 0x00CD;

    // PKEY_AudioEndpoint_FormFactor = {1da5d803-d492-4edd-8c23-e0c0ffee7f0e}, 0
    const PKEY_AUDIO_ENDPOINT_FORM_FACTOR: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x1da5d803_d492_4edd_8c23_e0c0ffee7f0e),
        pid: 0,
    };
    // PKEY_Device_InstanceId = {78c34fc8-104a-4aca-9ea4-524d52996e57}, 256
    const PKEY_DEVICE_INSTANCE_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x78c34fc8_104a_4aca_9ea4_524d52996e57),
        pid: 256,
    };
    // EndpointFormFactor values for Headphones (3) and Headset (5).
    const FORM_FACTOR_HEADPHONES: u32 = 3;
    const FORM_FACTOR_HEADSET: u32 = 5;

    static HOOK_TARGET_HWND: AtomicIsize = AtomicIsize::new(0);
    static STARTED: AtomicBool = AtomicBool::new(false);

    #[derive(Clone, Debug)]
    struct RenderEndpointInfo {
        is_earphone_or_bt: bool,
    }

    struct SharedAudioState {
        default_render_id: Option<String>,
        active_endpoints: HashMap<String, RenderEndpointInfo>,
        bt_audio_macs: HashSet<String>,
    }

    struct SharedGuard {
        app: AppHandle,
        audio: Mutex<SharedAudioState>,
        arbiter: Mutex<MediaEventArbiter>,
    }

    impl SharedGuard {
        fn monotonic_ms() -> u64 {
            static START: OnceLock<Instant> = OnceLock::new();
            START.get_or_init(Instant::now).elapsed().as_millis() as u64
        }

        fn bt_audio_macs(&self) -> HashSet<String> {
            self.audio
                .lock()
                .map(|s| s.bt_audio_macs.clone())
                .unwrap_or_default()
        }

        fn trigger_audio_disconnect(&self, reason: &'static str) {
            let now = Self::monotonic_ms();
            let directive = self
                .arbiter
                .lock()
                .map(|mut a| a.on_audio_disconnect(now, reason))
                .unwrap_or(GuardDirective::None);
            if directive != GuardDirective::None {
                apply_directive(&self.app, directive);
            }
        }
    }

    unsafe fn pwstr_to_string(ptr: PWSTR) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let result = ptr.to_string().unwrap_or_default();
        CoTaskMemFree(Some(ptr.0.cast()));
        result
    }

    unsafe fn pcwstr_to_string(ptr: &PCWSTR) -> String {
        if ptr.is_null() {
            return String::new();
        }
        ptr.to_string().unwrap_or_default()
    }

    unsafe fn inspect_render_device(device: &IMMDevice) -> Option<(String, RenderEndpointInfo, Option<String>)> {
        let id = pwstr_to_string(device.GetId().ok()?);
        if id.is_empty() {
            return None;
        }
        let mut is_earphone_or_bt = false;
        let mut bt_mac = None;
        if let Ok(store) = device.OpenPropertyStore(STGM_READ) {
            if let Ok(prop) = store.GetValue(&PKEY_AUDIO_ENDPOINT_FORM_FACTOR) {
                if let Ok(form) = u32::try_from(&prop) {
                    if form == FORM_FACTOR_HEADPHONES || form == FORM_FACTOR_HEADSET {
                        is_earphone_or_bt = true;
                    }
                }
            }
            if let Ok(prop) = store.GetValue(&PKEY_DEVICE_INSTANCE_ID) {
                let instance_id = prop.to_string();
                let lower = instance_id.to_ascii_lowercase();
                if is_bluetooth_device_path(&lower) {
                    is_earphone_or_bt = true;
                    bt_mac = extract_bt_mac(&instance_id);
                }
            }
        }
        Some((id, RenderEndpointInfo { is_earphone_or_bt }, bt_mac))
    }

    unsafe fn snapshot_audio_state(enumerator: &IMMDeviceEnumerator) -> SharedAudioState {
        let default_render_id = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .or_else(|_| enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia))
            .ok()
            .and_then(|dev| dev.GetId().ok())
            .map(|id| pwstr_to_string(id))
            .filter(|id| !id.is_empty());

        let mut active_endpoints = HashMap::new();
        let mut bt_audio_macs = HashSet::new();
        if let Ok(collection) = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
            let count = collection.GetCount().unwrap_or(0);
            for index in 0..count {
                if let Ok(device) = collection.Item(index) {
                    if let Some((id, info, mac)) = inspect_render_device(&device) {
                        active_endpoints.insert(id, info);
                        if let Some(mac) = mac {
                            bt_audio_macs.insert(mac);
                        }
                    }
                }
            }
        }
        SharedAudioState {
            default_render_id,
            active_endpoints,
            bt_audio_macs,
        }
    }

    #[implement(IMMNotificationClient)]
    struct AudioNotificationClient {
        shared: Arc<SharedGuard>,
    }

    impl IMMNotificationClient_Impl for AudioNotificationClient_Impl {
        fn OnDeviceStateChanged(
            &self,
            pwstrdeviceid: &PCWSTR,
            dwnewstate: DEVICE_STATE,
        ) -> windows::core::Result<()> {
            let id = unsafe { pcwstr_to_string(pwstrdeviceid) };
            if id.is_empty() {
                return Ok(());
            }
            let mut should_mute = false;
            if let Ok(mut state) = self.shared.audio.lock() {
                if dwnewstate != DEVICE_STATE_ACTIVE {
                    let was_default = state.default_render_id.as_deref() == Some(id.as_str());
                    let removed = state.active_endpoints.remove(&id);
                    if was_default || removed.is_some_and(|info| info.is_earphone_or_bt) {
                        should_mute = true;
                    }
                    if was_default {
                        state.default_render_id = None;
                    }
                }
            }
            if should_mute {
                self.shared.trigger_audio_disconnect("audio_device_disconnected");
            }
            // Refresh device snapshot on the STA message loop thread.
            let target = HOOK_TARGET_HWND.load(AtomicOrdering::Acquire);
            if target != 0 {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(target as *mut c_void)),
                        WM_AUDIO_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            Ok(())
        }

        fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let target = HOOK_TARGET_HWND.load(AtomicOrdering::Acquire);
            if target != 0 {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(target as *mut c_void)),
                        WM_AUDIO_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            Ok(())
        }

        fn OnDeviceRemoved(&self, pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let id = unsafe { pcwstr_to_string(pwstrdeviceid) };
            if id.is_empty() {
                return Ok(());
            }
            let mut should_mute = false;
            if let Ok(mut state) = self.shared.audio.lock() {
                let was_default = state.default_render_id.as_deref() == Some(id.as_str());
                let removed = state.active_endpoints.remove(&id);
                if was_default || removed.is_some_and(|info| info.is_earphone_or_bt) {
                    should_mute = true;
                }
                if was_default {
                    state.default_render_id = None;
                }
            }
            if should_mute {
                self.shared.trigger_audio_disconnect("audio_device_removed");
            }
            let target = HOOK_TARGET_HWND.load(AtomicOrdering::Acquire);
            if target != 0 {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(target as *mut c_void)),
                        WM_AUDIO_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            Ok(())
        }

        fn OnDefaultDeviceChanged(
            &self,
            flow: EDataFlow,
            role: ERole,
            pwstrdefaultdeviceid: &PCWSTR,
        ) -> windows::core::Result<()> {
            if flow != eRender || (role != eConsole && role != eMultimedia) {
                return Ok(());
            }
            let new_id = unsafe { pcwstr_to_string(pwstrdefaultdeviceid) };
            let next = (!new_id.is_empty()).then_some(new_id);
            let mut changed_from_existing = false;
            if let Ok(mut state) = self.shared.audio.lock() {
                if state.default_render_id.is_some() && state.default_render_id != next {
                    changed_from_existing = true;
                }
                state.default_render_id = next;
            }
            if changed_from_existing {
                self.shared
                    .trigger_audio_disconnect("default_audio_device_changed");
            }
            let target = HOOK_TARGET_HWND.load(AtomicOrdering::Acquire);
            if target != 0 {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(target as *mut c_void)),
                        WM_AUDIO_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            Ok(())
        }

        fn OnPropertyValueChanged(
            &self,
            _pwstrdeviceid: &PCWSTR,
            _key: &PROPERTYKEY,
        ) -> windows::core::Result<()> {
            Ok(())
        }
    }

    struct CachedRawDevice {
        path: String,
        preparsed: Vec<u8>,
        pressed_consumer_usages: HashSet<u16>,
    }

    struct LoopState {
        shared: Arc<SharedGuard>,
        enumerator: Option<IMMDeviceEnumerator>,
        devices: HashMap<usize, CachedRawDevice>,
        ll_timer_active: bool,
    }

    std::thread_local! {
        static LOOP_STATE: std::cell::RefCell<Option<LoopState>> = const { std::cell::RefCell::new(None) };
    }

    unsafe fn load_raw_device(handle: HANDLE) -> CachedRawDevice {
        let mut chars = 0u32;
        let _ = GetRawInputDeviceInfoW(Some(handle), RIDI_DEVICENAME, None, &mut chars);
        let path = if chars > 0 {
            let mut buf = vec![0u16; chars as usize];
            let got = GetRawInputDeviceInfoW(
                Some(handle),
                RIDI_DEVICENAME,
                Some(buf.as_mut_ptr().cast()),
                &mut chars,
            );
            if got != u32::MAX && got > 0 {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                String::from_utf16_lossy(&buf[..end])
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let mut pp_size = 0u32;
        let _ = GetRawInputDeviceInfoW(Some(handle), RIDI_PREPARSEDDATA, None, &mut pp_size);
        let preparsed = if pp_size > 0 && pp_size <= 1_048_576 {
            let mut buf = vec![0u8; pp_size as usize];
            let got = GetRawInputDeviceInfoW(
                Some(handle),
                RIDI_PREPARSEDDATA,
                Some(buf.as_mut_ptr().cast()),
                &mut pp_size,
            );
            if got != u32::MAX && got > 0 {
                buf.truncate(got as usize);
                buf
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        CachedRawDevice {
            path,
            preparsed,
            pressed_consumer_usages: HashSet::new(),
        }
    }

    unsafe fn handle_raw_input(hwnd: HWND, state: &mut LoopState, lparam: LPARAM) {
        let mut size = 0u32;
        let header_size = size_of::<RAWINPUTHEADER>() as u32;
        if GetRawInputData(
            HRAWINPUT(lparam.0 as *mut c_void),
            RID_INPUT,
            None,
            &mut size,
            header_size,
        ) != 0
            || size < header_size
            || size > 65_536
        {
            return;
        }
        let mut buffer = vec![0u8; size as usize];
        let copied = GetRawInputData(
            HRAWINPUT(lparam.0 as *mut c_void),
            RID_INPUT,
            Some(buffer.as_mut_ptr().cast()),
            &mut size,
            header_size,
        );
        if copied == u32::MAX || copied < header_size {
            return;
        }
        let raw = &*(buffer.as_ptr() as *const RAWINPUT);
        let handle = raw.header.hDevice;
        if handle.0.is_null() {
            // Software-injected SendInput (e.g. mouse macro software) is handled
            // via the deferred WH_KEYBOARD_LL path.
            return;
        }
        let handle_key = handle.0 as usize;
        let device = state
            .devices
            .entry(handle_key)
            .or_insert_with(|| load_raw_device(handle));
        let bt_macs = state.shared.bt_audio_macs();
        let origin = classify_raw_input_device(&device.path, &bt_macs);

        let mut actions = Vec::new();
        if raw.header.dwType == RIM_TYPEKEYBOARD.0 {
            let kb = raw.data.keyboard;
            let key_up = (kb.Flags as u32) & RI_KEY_BREAK != 0;
            if !key_up {
                if kb.VKey == VK_MEDIA_PLAY_PAUSE.0 {
                    actions.push(MediaKeyAction::PlayPause);
                } else if kb.VKey == VK_MEDIA_STOP.0 {
                    actions.push(MediaKeyAction::Stop);
                }
            }
        } else if raw.header.dwType == RIM_TYPEHID.0 && !device.preparsed.is_empty() {
            let hid_size = raw.data.hid.dwSizeHid as usize;
            let hid_count = raw.data.hid.dwCount as usize;
            let data_offset = size_of::<RAWINPUTHEADER>() + 8; // dwSizeHid (4) + dwCount (4)
            if hid_size > 0 && hid_count > 0 && data_offset + hid_size * hid_count <= buffer.len() {
                let mut current_pressed = HashSet::new();
                for i in 0..hid_count {
                    let start = data_offset + i * hid_size;
                    let report = &mut buffer[start..start + hid_size];
                    let mut usages = [0u16; 32];
                    let mut usage_len = usages.len() as u32;
                    let status = HidP_GetUsages(
                        HidP_Input,
                        USAGE_PAGE_CONSUMER,
                        Some(0),
                        usages.as_mut_ptr(),
                        &mut usage_len,
                        PHIDP_PREPARSED_DATA(device.preparsed.as_ptr() as isize),
                        report,
                    );
                    if status == HIDP_STATUS_SUCCESS {
                        for &usage in &usages[..(usage_len as usize).min(usages.len())] {
                            current_pressed.insert(usage);
                            if !device.pressed_consumer_usages.contains(&usage) {
                                match usage {
                                    CONSUMER_PLAY_PAUSE => actions.push(MediaKeyAction::PlayPause),
                                    CONSUMER_PAUSE => actions.push(MediaKeyAction::Pause),
                                    CONSUMER_STOP => actions.push(MediaKeyAction::Stop),
                                    CONSUMER_PLAY => actions.push(MediaKeyAction::Play),
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                device.pressed_consumer_usages = current_pressed;
            }
        }

        if actions.is_empty() {
            return;
        }
        let now = SharedGuard::monotonic_ms();
        let mut directives = Vec::new();
        if let Ok(mut arbiter) = state.shared.arbiter.lock() {
            for action in actions {
                let directive = arbiter.on_raw_input(origin, action, now);
                if directive != GuardDirective::None {
                    directives.push(directive);
                }
            }
        }
        // Cancel any pending deferred WH_KEYBOARD_LL timer since physical Raw
        // Input has definitively classified this event.
        if state.ll_timer_active {
            let _ = KillTimer(Some(hwnd), TIMER_DEFER_LL_KEY);
            state.ll_timer_active = false;
        }
        for directive in directives {
            apply_directive(&state.shared.app, directive);
        }
    }

    unsafe extern "system" fn ll_keyboard_proc(
        ncode: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if ncode >= 0 && (wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN) {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if kb.vkCode == VK_MEDIA_PLAY_PAUSE.0 as u32 || kb.vkCode == VK_MEDIA_STOP.0 as u32 {
                let target = HOOK_TARGET_HWND.load(AtomicOrdering::Acquire);
                if target != 0 {
                    let _ = PostMessageW(
                        Some(HWND(target as *mut c_void)),
                        WM_LL_MEDIA_KEY,
                        WPARAM(kb.vkCode as usize),
                        LPARAM(kb.flags.0 as isize),
                    );
                }
            }
        }
        CallNextHookEx(None, ncode, wparam, lparam)
    }

    unsafe extern "system" fn guard_wnd_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_INPUT => {
                LOOP_STATE.with(|cell| {
                    if let Ok(mut borrow) = cell.try_borrow_mut() {
                        if let Some(state) = borrow.as_mut() {
                            handle_raw_input(hwnd, state, lparam);
                        }
                    }
                });
                LRESULT(0)
            }
            WM_LL_MEDIA_KEY => {
                LOOP_STATE.with(|cell| {
                    if let Ok(mut borrow) = cell.try_borrow_mut() {
                        if let Some(state) = borrow.as_mut() {
                            SetTimer(Some(hwnd), TIMER_DEFER_LL_KEY, DEFER_LL_KEY_MS, None);
                            state.ll_timer_active = true;
                        }
                    }
                });
                LRESULT(0)
            }
            WM_TIMER if wparam.0 == TIMER_DEFER_LL_KEY => {
                let _ = KillTimer(Some(hwnd), TIMER_DEFER_LL_KEY);
                let action = LOOP_STATE.with(|cell| {
                    let mut borrow = cell.borrow_mut();
                    let state = borrow.as_mut()?;
                    state.ll_timer_active = false;
                    let now = SharedGuard::monotonic_ms();
                    let directive = state
                        .shared
                        .arbiter
                        .lock()
                        .ok()
                        .map(|mut a| a.on_deferred_ll_key(now))
                        .unwrap_or(GuardDirective::None);
                    Some((state.shared.app.clone(), directive))
                });
                if let Some((app, directive)) = action {
                    apply_directive(&app, directive);
                }
                LRESULT(0)
            }
            WM_AUDIO_EVENT => {
                LOOP_STATE.with(|cell| {
                    if let Ok(mut borrow) = cell.try_borrow_mut() {
                        if let Some(state) = borrow.as_mut() {
                            if let Some(enumerator) = &state.enumerator {
                                let refreshed = snapshot_audio_state(enumerator);
                                if let Ok(mut audio) = state.shared.audio.lock() {
                                    audio.active_endpoints = refreshed.active_endpoints;
                                    audio.bt_audio_macs = refreshed.bt_audio_macs;
                                    if audio.default_render_id.is_none() {
                                        audio.default_render_id = refreshed.default_render_id;
                                    }
                                }
                                // Evict cached raw devices so newly reconnected devices
                                // pick up updated paths/MACs cleanly.
                                state.devices.clear();
                            }
                        }
                    }
                });
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    pub(crate) fn install(app: &AppHandle) {
        if STARTED.swap(true, AtomicOrdering::AcqRel) {
            return;
        }
        let app = app.clone();
        let _ = thread::Builder::new()
            .name("chzzk-media-guard".into())
            .spawn(move || unsafe {
                let com_ok = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
                let enumerator: Option<IMMDeviceEnumerator> = if com_ok {
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()
                } else {
                    None
                };
                let initial_audio = enumerator
                    .as_ref()
                    .map(|e| snapshot_audio_state(e))
                    .unwrap_or(SharedAudioState {
                        default_render_id: None,
                        active_endpoints: HashMap::new(),
                        bt_audio_macs: HashSet::new(),
                    });
                let shared = Arc::new(SharedGuard {
                    app,
                    audio: Mutex::new(initial_audio),
                    arbiter: Mutex::new(MediaEventArbiter::default()),
                });

                let client: Option<IMMNotificationClient> = enumerator.as_ref().and_then(|enum_ref| {
                    let client: IMMNotificationClient = AudioNotificationClient {
                        shared: shared.clone(),
                    }
                    .into();
                    enum_ref
                        .RegisterEndpointNotificationCallback(&client)
                        .ok()
                        .map(|_| client)
                });
                if client.is_none() {
                    tracing::warn!("CHZZK audio endpoint disconnect monitor unavailable");
                }

                let hinstance = GetModuleHandleW(None).unwrap_or_default();
                let class_name = w!("AtsumiChzzkMediaGuardMsgWindow");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(guard_wnd_proc),
                    hInstance: hinstance.into(),
                    lpszClassName: class_name,
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);
                let hwnd = match CreateWindowExW(
                    Default::default(),
                    class_name,
                    w!(""),
                    Default::default(),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    Some(hinstance.into()),
                    None,
                ) {
                    Ok(hwnd) => hwnd,
                    Err(error) => {
                        tracing::warn!(%error, "could not create CHZZK media guard message window");
                        if let (Some(enum_ref), Some(c)) = (&enumerator, &client) {
                            let _ = enum_ref.UnregisterEndpointNotificationCallback(c);
                        }
                        if com_ok {
                            CoUninitialize();
                        }
                        STARTED.store(false, AtomicOrdering::Release);
                        return;
                    }
                };

                HOOK_TARGET_HWND.store(hwnd.0 as isize, AtomicOrdering::Release);

                let rid = [
                    RAWINPUTDEVICE {
                        usUsagePage: USAGE_PAGE_GENERIC_DESKTOP,
                        usUsage: USAGE_KEYBOARD,
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                    RAWINPUTDEVICE {
                        usUsagePage: USAGE_PAGE_CONSUMER,
                        usUsage: USAGE_CONSUMER_CONTROL,
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                ];
                if RegisterRawInputDevices(&rid, size_of::<RAWINPUTDEVICE>() as u32).is_err() {
                    tracing::warn!("could not register CHZZK Raw Input media classifier");
                }

                let hook: Option<HHOOK> =
                    SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), None, 0).ok();
                if hook.is_none() {
                    tracing::warn!("could not install CHZZK low-level media key listener");
                }

                LOOP_STATE.with(|cell| {
                    *cell.borrow_mut() = Some(LoopState {
                        shared: shared.clone(),
                        enumerator: enumerator.clone(),
                        devices: HashMap::new(),
                        ll_timer_active: false,
                    });
                });

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                HOOK_TARGET_HWND.store(0, AtomicOrdering::Release);
                if let Some(h) = hook {
                    let _ = UnhookWindowsHookEx(h);
                }
                let _ = DestroyWindow(hwnd);
                LOOP_STATE.with(|cell| {
                    *cell.borrow_mut() = None;
                });
                if let (Some(enum_ref), Some(c)) = (&enumerator, &client) {
                    let _ = enum_ref.UnregisterEndpointNotificationCallback(c);
                }
                if com_ok {
                    CoUninitialize();
                }
                STARTED.store(false, AtomicOrdering::Release);
            });
    }

    pub(crate) fn shutdown() {
        let target = HOOK_TARGET_HWND.swap(0, AtomicOrdering::AcqRel);
        if target != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(target as *mut c_void)),
                    WM_QUIT,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub(crate) fn install(_: &AppHandle) {}
    pub(crate) fn shutdown() {}
}

pub fn install(app: &AppHandle) {
    platform::install(app);
}

pub fn shutdown() {
    platform::shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_bluetooth_avrcp_and_audio_mac_separately_from_keyboards_and_mice() {
        let mut bt_audio = HashSet::new();
        bt_audio.insert("AABBCCDDEEFF".to_owned());

        // Bluetooth AVRCP HID consumer control
        assert_eq!(
            classify_raw_input_device(
                r"\\?\HID#{0000110e-0000-1000-8000-00805f9b34fb}_LOCALMFG&0002#8&1a2b&0&0000#{4d1e55b2}",
                &bt_audio,
            ),
            DeviceOrigin::BluetoothAudioAvrcp
        );
        // Bluetooth headset matched via MAC of active audio endpoint
        assert_eq!(
            classify_raw_input_device(
                r"\\?\HID#BTHENUM_DEV_AABBCCDDEEFF&Col02#9&3344&0&0001#{4d1e55b2}",
                &bt_audio,
            ),
            DeviceOrigin::BluetoothAudioAvrcp
        );
        // Hands-free profile enumerator
        assert_eq!(
            classify_raw_input_device(r"\\?\BTHHFENUM#BthHFPAudio#8&1234", &bt_audio),
            DeviceOrigin::BluetoothAudioAvrcp
        );
        // USB keyboard / 2.4GHz mouse dongle
        assert_eq!(
            classify_raw_input_device(r"\\?\HID#VID_046D&PID_C548&MI_01&Col02#7&1234", &bt_audio),
            DeviceOrigin::KeyboardOrMouse
        );
        // Bluetooth keyboard (different MAC, HID profile 0x1124, not in bt_audio)
        assert_eq!(
            classify_raw_input_device(
                r"\\?\HID#{00001124-0000-1000-8000-00805f9b34fb}_VID&02046D&PID&B369#8&112233445566",
                &bt_audio,
            ),
            DeviceOrigin::KeyboardOrMouse
        );
    }

    #[test]
    fn extracts_bluetooth_mac_only_from_bluetooth_paths() {
        assert_eq!(
            extract_bt_mac(r"BTHENUM\{0000110B-0000-1000-8000-00805F9B34FB}_LOCALMFG&0002\7&123&0&143F0AB9CD01_C00000000"),
            Some("143F0AB9CD01".to_owned())
        );
        assert_eq!(extract_bt_mac(r"USB\VID_046D&PID_C548\143F0AB9CD01"), None);
    }

    #[test]
    fn bluetooth_avrcp_pause_never_pauses_triggers_auto_mute_and_suppresses_ll_echo() {
        let mut arbiter = MediaEventArbiter::default();
        assert_eq!(
            arbiter.on_raw_input(DeviceOrigin::BluetoothAudioAvrcp, MediaKeyAction::Pause, 1000),
            GuardDirective::AutoMute("bluetooth_avrcp_pause")
        );
        // Accompanying WH_KEYBOARD_LL synthetic media key 25ms later must be blocked.
        assert_eq!(arbiter.on_deferred_ll_key(1025), GuardDirective::None);
        // Bluetooth Play on reconnect never pauses or unmutes.
        assert_eq!(
            arbiter.on_raw_input(DeviceOrigin::BluetoothAudioAvrcp, MediaKeyAction::Play, 2000),
            GuardDirective::None
        );
    }

    #[test]
    fn keyboard_and_mouse_media_keys_toggle_once_without_double_firing() {
        let mut arbiter = MediaEventArbiter::default();
        // Physical USB keyboard media key: Raw Input toggles once, deferred LL key dedupes.
        assert_eq!(
            arbiter.on_raw_input(DeviceOrigin::KeyboardOrMouse, MediaKeyAction::PlayPause, 5000),
            GuardDirective::TogglePause
        );
        assert_eq!(arbiter.on_deferred_ll_key(5025), GuardDirective::None);

        // Software-injected mouse macro (e.g. G Hub SendInput): no Raw Input -> LL key toggles!
        assert_eq!(arbiter.on_deferred_ll_key(6000), GuardDirective::TogglePause);
    }

    #[test]
    fn audio_disconnect_triggers_auto_mute_and_suppresses_concurrent_media_keys() {
        let mut arbiter = MediaEventArbiter::default();
        assert_eq!(
            arbiter.on_audio_disconnect(10_000, "default_audio_device_changed"),
            GuardDirective::AutoMute("default_audio_device_changed")
        );
        // Second rapid OS callback for same unplug is debounced.
        assert_eq!(
            arbiter.on_audio_disconnect(10_040, "audio_device_disconnected"),
            GuardDirective::None
        );
        // Spurious media key burst during disconnect churn is suppressed.
        assert_eq!(arbiter.on_deferred_ll_key(10_500), GuardDirective::None);
        // Later explicit keyboard/mouse press works normally again.
        assert_eq!(arbiter.on_deferred_ll_key(12_000), GuardDirective::TogglePause);
    }
}
