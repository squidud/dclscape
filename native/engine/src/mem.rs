//! Where the engine's RAM goes, measured (not estimated): Rust's live heap bytes,
//! the process heap's committed size, the process's private bytes and working set
//! (from Windows, or the macOS equivalents), and the graphics card's use of system memory (from DXGI).

use std::alloc::{GlobalAlloc, Layout};
// mimalloc, not the OS heap: Windows' process heap serialises allocation behind one lock and,
// with ~22 GB of tile data live, every decode thread queued on it (PC run 2026-12-11)
use mimalloc::MiMalloc as System;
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

/// (committed, in use) of the allocator: memory mimalloc holds from the OS, and what Rust holds
pub fn heap() -> (u64, u64) {
    let (mut el, mut us, mut sy, mut rss, mut prss, mut commit, mut pcommit, mut pf) = (0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0usize);
    unsafe { libmimalloc_sys::mi_process_info(&mut el, &mut us, &mut sy, &mut rss, &mut prss, &mut commit, &mut pcommit, &mut pf) };
    (commit as u64, live_and_peak_now())
}

fn live_and_peak_now() -> u64 {
    LIVE.load(Ordering::Relaxed).max(0) as u64
}

/// hand freed memory back to the OS (after dropping caches, and when a job ends)
pub fn release() {
    unsafe { libmimalloc_sys::mi_collect(true) };
}

/// collect freed memory in every rayon worker's heap too. mimalloc gives memory back per thread:
/// a block allocated on a worker (tiles are decoded on rayon workers) and freed on the main thread
/// waits on that worker's list until the worker itself allocates or collects, so idle workers
/// keep it (mi_collect on the main thread alone doesn't reach it).
pub fn release_all() {
    rayon::broadcast(|_| unsafe { libmimalloc_sys::mi_collect(true) });
    release();
}

/// `dcl-engine --alloc-test`: tile-like allocations made on rayon workers, held and freed on the
/// main thread (as the engine's RAM cache does); prints what mimalloc holds from the OS vs live
pub fn alloc_test() {
    use rayon::prelude::*;
    let show = |what: &str| {
        let (commit, live) = heap();
        let (private, _, _) = process();
        println!("{what:<52} live {:>6} MB | allocator holds {:>6} MB | process {:>6} MB", live >> 20, commit >> 20, private >> 20);
    };
    show("start");
    let make = |n: usize, seed: u64| -> Vec<Vec<u8>> {
        (0..n).into_par_iter().map(|i| {
            let mut x = (i as u64 + seed).wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            x ^= x >> 29;
            // decoded tile parts: mostly 16 KB - 1 MB, some up to 4 MB
            let size = if x % 10 == 0 { 1 << 20 | (x as usize % (3 << 20)) } else { 16 << 10 | (x as usize % (1 << 20)) };
            vec![1u8; size]
        }).collect()
    };
    let mut held = make(24_000, 1);
    show("1. tile-sized blocks made on workers, held on main");
    let mut kept = Vec::new();
    for (i, v) in held.drain(..).enumerate() {
        if i % 3 != 0 { drop(v); } else { kept.push(v); }
    }
    show("2. two thirds freed on main (scattered)");
    release();
    show("3. after mi_collect on main only");
    let t = std::time::Instant::now();
    release_all();
    show(&format!("4. after mi_collect on every worker too ({:.0} ms)", t.elapsed().as_secs_f64() * 1000.0));
    let more = make(12_000, 7);
    show("5. half as many more made on workers");
    drop(kept);
    drop(more);
    release_all();
    show("6. all freed, collected everywhere");
}
