// A render can take hours without anyone touching the computer. Used by the engine and by the app (src-tauri), which
// prepares the frames before the engine starts.

/// Keeps the computer from idle-sleeping while it lives (the display may still sleep).
/// On Windows it belongs to the thread that made it: end it there.
pub struct KeepAwake {
    #[cfg(target_os = "macos")]
    id: u32,
}

#[cfg(target_os = "macos")]
impl KeepAwake {
    pub fn new() -> KeepAwake {
        #[link(name = "IOKit", kind = "framework")]
        unsafe extern "C" {
            fn IOPMAssertionCreateWithName(kind: *const std::ffi::c_void, level: u32, name: *const std::ffi::c_void, id: *mut u32) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        unsafe extern "C" {
            fn CFStringCreateWithCString(alloc: *const std::ffi::c_void, s: *const i8, enc: u32) -> *const std::ffi::c_void;
            fn CFRelease(p: *const std::ffi::c_void);
        }
        const UTF8: u32 = 0x0800_0100;
        let mut id = 0u32;
        unsafe {
            let kind = CFStringCreateWithCString(std::ptr::null(), c"PreventUserIdleSystemSleep".as_ptr(), UTF8);
            let name = CFStringCreateWithCString(std::ptr::null(), c"DCLScape render".as_ptr(), UTF8);
            if !kind.is_null() && !name.is_null() {
                IOPMAssertionCreateWithName(kind, 255, name, &mut id);
            }
            if !kind.is_null() { CFRelease(kind); }
            if !name.is_null() { CFRelease(name); }
        }
        KeepAwake { id }
    }
}

#[cfg(target_os = "macos")]
impl Drop for KeepAwake {
    fn drop(&mut self) {
        #[link(name = "IOKit", kind = "framework")]
        unsafe extern "C" {
            fn IOPMAssertionRelease(id: u32) -> i32;
        }
        if self.id != 0 {
            unsafe { IOPMAssertionRelease(self.id) };
        }
    }
}

#[cfg(windows)]
impl KeepAwake {
    pub fn new() -> KeepAwake {
        use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
        KeepAwake {}
    }
}

#[cfg(windows)]
impl Drop for KeepAwake {
    fn drop(&mut self) {
        use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS};
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
impl KeepAwake {
    pub fn new() -> KeepAwake {
        KeepAwake {}
    }
}

#[cfg(all(test, windows))]
#[test]
fn awake_while_it_lives() {
    use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    // (setting a state gives the one before it)
    let was = |s| unsafe { SetThreadExecutionState(s) };
    let a = KeepAwake::new();
    assert_eq!(was(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
    drop(a);
    assert_eq!(was(ES_CONTINUOUS), ES_CONTINUOUS);
}
