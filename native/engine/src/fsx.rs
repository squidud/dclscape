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

/// A name no other render uses, now or before: `start`, the process, the time and a count (two may start in one millisecond).
pub fn own_name(dir: &std::path::Path, start: &str) -> std::path::PathBuf {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    dir.join(format!("{start}{}-{ms}-{}.bin", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)))
}

/// A new file for scratch data that is gone as soon as nothing has it open: also when the render is stopped or crashes.
/// Never one that is there already: it could be another render's.
pub fn scratch_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::File::options();
    o.read(true).write(true).create_new(true);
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

/// Does a program have this file open? Only Windows can tell. Elsewhere it doesn't matter to that program: what it has
/// open stays usable when the name is deleted.
pub fn in_use(path: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // asks for the file alone, which Windows refuses while anyone has it open
        std::fs::File::options().read(true).share_mode(0).open(path).is_err()
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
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

    #[test]
    fn scratch_file_leaves_another_ones_alone() {
        let p = std::env::temp_dir().join(format!("dcl-scratch-taken-{}.bin", std::process::id()));
        std::fs::write(&p, b"another render's").unwrap();
        assert!(super::scratch_file(&p).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"another render's");
        std::fs::remove_file(&p).unwrap();
    }
}
