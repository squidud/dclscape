//! Where the engine's RAM goes, measured (not estimated): Rust's live heap bytes,
//! the process heap's committed size, the process's private bytes and working set
//! (from Windows, or the macOS equivalents), and the graphics card's use of system memory (from DXGI).

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicIsize, Ordering};

pub struct Counting;
static LIVE: AtomicIsize = AtomicIsize::new(0);
static PEAK: AtomicIsize = AtomicIsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = System.alloc(l);
        if !p.is_null() { add(l.size() as isize); }
        p
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        let p = System.alloc_zeroed(l);
        if !p.is_null() { add(l.size() as isize); }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        System.dealloc(p, l);
        LIVE.fetch_sub(l.size() as isize, Ordering::Relaxed);
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        let q = System.realloc(p, l, n);
        if !q.is_null() { add(n as isize - l.size() as isize); }
        q
    }
}

fn add(n: isize) {
    let v = LIVE.fetch_add(n, Ordering::Relaxed) + n;
    PEAK.fetch_max(v, Ordering::Relaxed);
}

/// bytes Rust code holds right now, and the most it held since the last call
pub fn live_and_peak() -> (u64, u64) {
    let l = LIVE.load(Ordering::Relaxed).max(0);
    let p = PEAK.swap(l, Ordering::Relaxed).max(0);
    (l as u64, p as u64)
}

/// (private bytes, working set, peak working set) of this process, from Windows
#[cfg(windows)]
pub fn process() -> (u64, u64, u64) {
    use windows::Win32::System::ProcessStatus::*;
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let mut c = PROCESS_MEMORY_COUNTERS_EX::default();
        let ok = K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c as *mut _ as *mut PROCESS_MEMORY_COUNTERS, std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32).as_bool();
        if !ok { return (0, 0, 0); }
        (c.PrivateUsage as u64, c.WorkingSetSize as u64, c.PeakWorkingSetSize as u64)
    }
}

/// (committed, in use) of the default process heap (where Rust's allocations go)
#[cfg(windows)]
pub fn heap() -> (u64, u64) {
    use windows::Win32::System::Memory::*;
    unsafe {
        let Ok(h) = GetProcessHeap() else { return (0, 0) };
        let mut s = HEAP_SUMMARY { cb: std::mem::size_of::<HEAP_SUMMARY>() as u32, ..Default::default() };
        if !HeapSummary(h, 0, &mut s).as_bool() { return (0, 0); }
        (s.cbCommitted as u64, s.cbAllocated as u64)
    }
}

/// (memory footprint as Activity Monitor shows it, resident size, peak resident size) of this process
#[cfg(target_os = "macos")]
pub fn process() -> (u64, u64, u64) {
    #[repr(C)]
    #[derive(Default)]
    struct VmInfo {
        virtual_size: u64, region_count: i32, page_size: i32, resident_size: u64, resident_size_peak: u64,
        device: u64, device_peak: u64, internal: u64, internal_peak: u64, external: u64, external_peak: u64,
        reusable: u64, reusable_peak: u64, pv_pmap: u64, pv_resident: u64, pv_virtual: u64,
        compressed: u64, compressed_peak: u64, compressed_lifetime: u64, phys_footprint: u64,
    }
    extern "C" {
        static mach_task_self_: u32;
        fn task_info(task: u32, flavor: i32, info: *mut i32, count: *mut u32) -> i32;
    }
    const TASK_VM_INFO: i32 = 22;
    unsafe {
        let mut v = VmInfo::default();
        let mut n = (std::mem::size_of::<VmInfo>() / 4) as u32;
        if task_info(mach_task_self_, TASK_VM_INFO, &mut v as *mut _ as *mut i32, &mut n) != 0 { return (0, 0, 0); }
        (v.phys_footprint, v.resident_size, v.resident_size_peak)
    }
}

/// (allocated, in use) across all malloc zones (where Rust's allocations go)
#[cfg(target_os = "macos")]
pub fn heap() -> (u64, u64) {
    #[repr(C)]
    #[derive(Default)]
    struct Stats { blocks_in_use: u32, size_in_use: usize, max_size_in_use: usize, size_allocated: usize }
    extern "C" {
        fn malloc_zone_statistics(zone: *mut std::ffi::c_void, stats: *mut Stats);
    }
    unsafe {
        let mut s = Stats::default();
        malloc_zone_statistics(std::ptr::null_mut(), &mut s);
        (s.size_allocated as u64, s.size_in_use as u64)
    }
}

/// Give memory freed inside the process back to the OS. macOS's allocator keeps freed
/// large blocks cached (measured 2026-12-10: a stopped job still held 1.4 GB of empty
/// MALLOC_LARGE, footprint 1.5 GB, until this was called).
#[cfg(target_os = "macos")]
pub fn release() {
    extern "C" {
        fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
    }
    unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
}

#[cfg(windows)]
pub fn release() {
    use windows::Win32::System::Memory::{GetProcessHeap, HeapCompact, HEAP_FLAGS};
    unsafe {
        if let Ok(h) = GetProcessHeap() {
            HeapCompact(h, HEAP_FLAGS(0));
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn release() {}
