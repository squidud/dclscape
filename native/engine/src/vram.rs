//! The graphics card's real memory use for this process, from Windows (DXGI).
//! wgpu can't say how much the driver really allocates (alignment, padding), and
//! counting our own bytes undercounts it, so the budget is checked against this.

#[cfg(windows)]
use windows::Win32::Graphics::Dxgi::*;

#[cfg(windows)]
pub struct Vram {
    adapter: IDXGIAdapter3,
    /// the card's own memory, bytes (next to nothing for graphics built into the processor)
    dedicated: u64,
}

#[cfg(windows)]
impl Vram {
    /// the adapter with the most dedicated memory (the discrete GPU wgpu picks with HighPerformance)
    pub fn new() -> Option<Vram> {
        unsafe {
            let f: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
            let mut best: Option<(usize, IDXGIAdapter1)> = None;
            let mut i = 0;
            while let Ok(a) = f.EnumAdapters1(i) {
                i += 1;
                let Ok(d) = a.GetDesc1() else { continue };
                if best.as_ref().map_or(true, |(m, _)| d.DedicatedVideoMemory > *m) {
                    best = Some((d.DedicatedVideoMemory, a));
                }
            }
            let (dedicated, a) = best?;
            let a3: IDXGIAdapter3 = windows::core::Interface::cast(&a).ok()?;
            Some(Vram { adapter: a3, dedicated: dedicated as u64 })
        }
    }

    /// (this process's use, what Windows lets this process use) of the card's own memory, bytes
    pub fn query(&self) -> Option<(u64, u64)> {
        unsafe {
            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            self.adapter.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut info).ok()?;
            Some((info.CurrentUsage, info.Budget))
        }
    }

    /// what this process keeps on the card itself, so not in the computer's RAM, bytes
    pub fn on_card(&self) -> u64 {
        self.query().map_or(0, |(used, _)| used.min(self.dedicated))
    }

    /// this process's use of system memory through the graphics driver (shared GPU memory), bytes
    pub fn shared(&self) -> u64 {
        unsafe {
            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            if self.adapter.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, &mut info).is_err() { return 0; }
            info.CurrentUsage
        }
    }
}

/// macOS: one memory pool shared by CPU and GPU. Metal reports what this process's GPU
/// objects take (currentAllocatedSize) and what it should stay under (recommendedMaxWorkingSetSize).
#[cfg(target_os = "macos")]
pub struct Vram {
    dev: metal::Device,
}

#[cfg(target_os = "macos")]
impl Vram {
    pub fn new() -> Option<Vram> {
        Some(Vram { dev: metal::Device::system_default()? })
    }
    pub fn query(&self) -> Option<(u64, u64)> {
        Some((self.dev.current_allocated_size(), self.dev.recommended_max_working_set_size()))
    }
    /// a Mac has no memory apart from its RAM
    pub fn on_card(&self) -> u64 {
        0
    }
    /// no separate "shared" pool on a Mac: all of it is shared
    pub fn shared(&self) -> u64 {
        0
    }
}
