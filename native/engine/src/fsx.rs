//! Positional file reads/writes with one name on every OS (Windows' seek_read/seek_write).

#[cfg(windows)]
pub use std::os::windows::fs::FileExt;

#[cfg(unix)]
pub trait FileExt {
    fn seek_read(&self, buf: &mut [u8], offset: u64) -> std::io::Result<usize>;
    fn seek_write(&self, buf: &[u8], offset: u64) -> std::io::Result<usize>;
}

#[cfg(unix)]
impl FileExt for std::fs::File {
    fn seek_read(&self, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
        std::os::unix::fs::FileExt::read_at(self, buf, offset)
    }
    fn seek_write(&self, buf: &[u8], offset: u64) -> std::io::Result<usize> {
        std::os::unix::fs::FileExt::write_at(self, buf, offset)
    }
}
