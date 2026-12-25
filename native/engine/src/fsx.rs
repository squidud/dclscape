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

/// A new file for scratch data that is gone as soon as nothing has it open: also when the render is stopped or crashes.
pub fn scratch_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::File::options();
    o.read(true).write(true).create(true).truncate(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        o.custom_flags(0x0400_0000); // FILE_FLAG_DELETE_ON_CLOSE
        o.open(path)
    }
    #[cfg(not(windows))]
    {
        let f = o.open(path)?;
        // an open file stays usable without its name
        let _ = std::fs::remove_file(path);
        Ok(f)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn scratch_file_works_and_leaves_nothing() {
        use super::FileExt;
        let p = std::env::temp_dir().join(format!("dcl-scratch-test-{}.bin", std::process::id()));
        let f = super::scratch_file(&p).unwrap();
        f.seek_write(b"hello", 3).unwrap();
        let mut b = [0u8; 5];
        f.seek_read(&mut b, 3).unwrap();
        assert_eq!(&b, b"hello");
        drop(f);
        assert!(!p.exists());
    }
}
