//! Keeps a job from ever taking the computer down with it.
//!
//! 2026-12-10, MacBook Pro 24 GB: the engine grew to ~38 GB during frame 0, the
//! Mac swapped until a kernel driver missed a 15 s deadline, and macOS panicked.
//! The PC's bluescreens came under the same kind of load. So, measured not estimated,
//! five times a second:
//!  - this process's real memory (Activity Monitor's "Memory" / Windows private bytes less what is on the card),
//!  - the whole machine: memory still available, macOS memory pressure, swap growth,
//!    Windows memory load.
//! Near a limit the job HOLDS (no new downloads, caches dropped); at a limit it
//! STOPS with a plain message and frees everything. A stopped job is a failed
//! render, never a frozen or crashed computer.
//!
//! While a job runs the computer is also kept from idle sleep (macOS panicked
//! while powering devices down for sleep under that load).

use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Level {
    Ok = 0,
    Hold = 1,
    Stop = 2,
}

pub struct Guard {
    level: AtomicU8,
    why: Mutex<String>,
    /// the process may use at most this many bytes
    pub limit: u64,
    pub total: u64,
    done: AtomicBool,
    /// (own bytes, system available bytes, swap used bytes) last read
    pub last: Mutex<(u64, u64, u64)>,
}

/// what the whole machine has right now
struct Sys {
    total: u64,
    /// memory that can be handed out without swapping
    available: u64,
    swap_used: u64,
    /// macOS: 1 normal, 2 warning, 4 critical; Windows: 0
    pressure: u32,
    /// Windows: percent of physical memory in use; macOS: 0
    load: u32,
}

#[cfg(target_os = "macos")]
fn sys() -> Sys {
    use std::ffi::CString;
    extern "C" {
        fn sysctlbyname(name: *const i8, old: *mut std::ffi::c_void, oldlen: *mut usize, new: *const std::ffi::c_void, newlen: usize) -> i32;
        fn mach_host_self() -> u32;
        fn host_statistics64(host: u32, flavor: i32, info: *mut i32, count: *mut u32) -> i32;
    }
    fn get<T: Default>(name: &str) -> T {
        let c = CString::new(name).unwrap();
        let mut v = T::default();
        let mut n = std::mem::size_of::<T>();
        unsafe { sysctlbyname(c.as_ptr(), &mut v as *mut T as *mut _, &mut n, std::ptr::null(), 0) };
        v
    }
    #[repr(C)]
    #[derive(Default)]
    struct Swap { total: u64, avail: u64, used: u64, pagesize: u32, encrypted: u32 }
    #[repr(C)]
    #[derive(Default)]
    struct Vm64 {
        free: u32, active: u32, inactive: u32, wire: u32, zero_fill: u64, reactivations: u64, pageins: u64, pageouts: u64,
        faults: u64, cow_faults: u64, lookups: u64, hits: u64, purges: u64, purgeable: u32, speculative: u32,
        decompressions: u64, compressions: u64, swapins: u64, swapouts: u64, compressor_page_count: u32, throttled: u32,
        external_page_count: u32, internal_page_count: u32, total_uncompressed_pages_in_compressor: u64,
    }
    const HOST_VM_INFO64: i32 = 4;
    let total: u64 = get("hw.memsize");
    let page: u64 = get::<u64>("hw.pagesize").max(4096);
    let swap: Swap = get("vm.swapusage");
    let pressure: u32 = get("kern.memorystatus_vm_pressure_level");
    let mut v = Vm64::default();
    let mut n = (std::mem::size_of::<Vm64>() / 4) as u32;
    let ok = unsafe { host_statistics64(mach_host_self(), HOST_VM_INFO64, &mut v as *mut _ as *mut i32, &mut n) } == 0;
    // free + file cache macOS drops without writing anything (Activity Monitor's
    // "cached files" side): external pages, purgeable, speculative
    let available = if ok { (v.free as u64 + v.external_page_count as u64 + v.purgeable as u64 + v.speculative as u64) * page } else { total };
    Sys { total, available: available.min(total), swap_used: swap.used, pressure, load: 0 }
}

#[cfg(windows)]
fn sys() -> Sys {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    if unsafe { GlobalMemoryStatusEx(&mut m) }.is_err() {
        return Sys { total: 0, available: u64::MAX, swap_used: 0, pressure: 0, load: 0 };
    }
    Sys { total: m.ullTotalPhys, available: m.ullAvailPhys, swap_used: pagefile_in_use(), pressure: 0, load: m.dwMemoryLoad }
}

/// bytes actually written to the page files (what Windows has swapped out). Not "commit minus RAM in
/// use": that counts memory programs reserved but never touched, and measured 2026-12-11 it jumped
/// 4.6 GB in 50 s with 40 GB of RAM free, which stopped a render for nothing.
#[cfg(windows)]
fn pagefile_in_use() -> u64 {
    #[repr(C)]
    struct PageFileInfo { next: u32, total_pages: u32, in_use_pages: u32, peak_pages: u32, name_len: u16, name_max: u16, name: *const u16 }
    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(class: u32, buf: *mut u8, len: u32, ret: *mut u32) -> i32;
    }
    const SYSTEM_PAGE_FILE_INFORMATION: u32 = 18;
    let mut buf = vec![0u64; 512];
    let mut ret = 0u32;
    let st = unsafe { NtQuerySystemInformation(SYSTEM_PAGE_FILE_INFORMATION, buf.as_mut_ptr() as *mut u8, (buf.len() * 8) as u32, &mut ret) };
    if st < 0 || ret == 0 {
        return 0;
    }
    let base = buf.as_ptr() as *const u8;
    let (mut off, mut pages) = (0usize, 0u64);
    loop {
        if off + std::mem::size_of::<PageFileInfo>() > buf.len() * 8 { break; }
        let e = unsafe { &*(base.add(off) as *const PageFileInfo) };
        pages += e.in_use_pages as u64;
        if e.next == 0 { break; }
        off += e.next as usize;
    }
    pages * 4096
}

#[cfg(not(any(windows, target_os = "macos")))]
fn sys() -> Sys {
    let s = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let kb = |k: &str| s.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024;
    Sys { total: kb("MemTotal:"), available: kb("MemAvailable:"), swap_used: kb("SwapTotal:").saturating_sub(kb("SwapFree:")), pressure: 0, load: 0 }
}

/// This process's RAM. Windows' figure counts what the program keeps on the graphics card too: 16.2 GB for a 4K city
/// frame that had 9.7 GB in RAM, which stopped such a render on a 16 GB PC (limit 9.6 GB) long before RAM ran short.
fn own(card: Option<&crate::vram::Vram>) -> u64 {
    crate::mem::process().0.saturating_sub(card.map_or(0, |c| c.on_card()))
}

impl Guard {
    /// `limit_mb` 0 = automatic: 60% of physical memory
    pub fn start(limit_mb: u64) -> Arc<Guard> {
        let s = sys();
        let auto = s.total / 100 * 60;
        let limit = if limit_mb == 0 { auto } else { (limit_mb << 20).min(s.total / 100 * 85) };
        let g = Arc::new(Guard { level: AtomicU8::new(0), why: Mutex::new(String::new()), limit, total: s.total, done: AtomicBool::new(false), last: Mutex::new((0, s.available, s.swap_used)) });
        let swap0 = s.swap_used;
        let w = g.clone();
        std::thread::Builder::new().name("memory guard".into()).spawn(move || {
            let _awake = KeepAwake::new();
            let card = crate::vram::Vram::new();
            while !w.done.load(Ordering::Relaxed) {
                w.check(swap0, card.as_ref());
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }).expect("guard thread");
        g
    }

    fn check(&self, swap0: u64, card: Option<&crate::vram::Vram>) {
        let s = sys();
        let me = own(card);
        *self.last.lock() = (me, s.available, s.swap_used);
        let gb = |b: u64| b as f64 / (1u64 << 30) as f64;
        // the machine must keep this much free for itself and other apps
        let floor = (s.total / 100 * 4).max(1 << 30);
        let swap_grew = s.swap_used.saturating_sub(swap0);
        let stop = if me >= self.limit {
            Some(format!("the render needed more memory than its limit ({:.1} GB of {:.1} GB allowed)", gb(me), gb(self.limit)))
        } else if s.available < floor {
            Some(format!("the computer was nearly out of memory ({:.1} GB left; this render used {:.1} GB)", gb(s.available), gb(me)))
        } else if s.pressure >= 4 {
            Some(format!("macOS reported critical memory pressure (this render used {:.1} GB)", gb(me)))
        } else if swap_grew > 2 << 30 {
            Some(format!("the computer started swapping memory to disk ({:.1} GB since the render began; this render used {:.1} GB)", gb(swap_grew), gb(me)))
        } else if s.load >= 95 {
            Some(format!("Windows reported {}% of memory in use (this render used {:.1} GB)", s.load, gb(me)))
        } else {
            None
        };
        if let Some(why) = stop {
            if self.level.swap(Level::Stop as u8, Ordering::SeqCst) != Level::Stop as u8 {
                *self.why.lock() = why;
            }
            return;
        }
        if self.level.load(Ordering::Relaxed) == Level::Stop as u8 {
            return;
        }
        let hold = me >= self.limit / 100 * 85 || s.available < floor * 2 || s.pressure >= 2 || swap_grew > 512 << 20 || s.load >= 90;
        self.level.store(if hold { Level::Hold as u8 } else { Level::Ok as u8 }, Ordering::Relaxed);
    }

    pub fn level(&self) -> Level {
        match self.level.load(Ordering::Relaxed) {
            0 => Level::Ok,
            1 => Level::Hold,
            _ => Level::Stop,
        }
    }

    /// Err once the job must stop
    pub fn ok(&self) -> anyhow::Result<()> {
        if self.level() == Level::Stop {
            anyhow::bail!("render stopped to protect the computer: {}", self.why.lock());
        }
        Ok(())
    }

    /// "own 3.2 GB of 14.4 GB limit, machine 9.1 GB available, swap 0.0 GB"
    pub fn describe(&self) -> String {
        let (me, av, sw) = *self.last.lock();
        let gb = |b: u64| b as f64 / (1u64 << 30) as f64;
        format!("memory {:.1} GB of {:.1} GB limit, {:.1} GB free on the machine, swap {:.1} GB{}", gb(me), gb(self.limit), gb(av), gb(sw), if self.level() == Level::Hold { " (HOLDING)" } else { "" })
    }
}

/// a job's guard: ends the watcher thread when the job ends
pub struct JobGuard(pub Arc<Guard>);

impl Drop for JobGuard {
    fn drop(&mut self) {
        self.0.done.store(true, Ordering::Relaxed);
    }
}

/// keeps the computer from idle-sleeping while it lives (the display may still sleep)
struct KeepAwake {
    #[cfg(target_os = "macos")]
    id: u32,
}

#[cfg(target_os = "macos")]
impl KeepAwake {
    fn new() -> KeepAwake {
        #[link(name = "IOKit", kind = "framework")]
        extern "C" {
            fn IOPMAssertionCreateWithName(kind: *const std::ffi::c_void, level: u32, name: *const std::ffi::c_void, id: *mut u32) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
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
        extern "C" {
            fn IOPMAssertionRelease(id: u32) -> i32;
        }
        if self.id != 0 {
            unsafe { IOPMAssertionRelease(self.id) };
        }
    }
}

#[cfg(windows)]
impl KeepAwake {
    fn new() -> KeepAwake {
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
    fn new() -> KeepAwake {
        KeepAwake {}
    }
}
