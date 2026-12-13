//! Copying a recording's audio file to its place in the recordings folder
//! without ever touching another file that holds that name.
//!
//! The destination is created by the copy itself (never opened if something
//! is already there) and written through that one handle. Nothing is done to
//! the destination by path afterwards, so a file that isn't this copy's own
//! is never written, replaced or removed, whatever happens meanwhile. The
//! copy only ever lands in the app's own recordings folder: the caller names
//! the file, not where it goes.

use serde::Serialize;
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::path::Path;
use tauri::{AppHandle, Manager};

/// The folder inside the app's data directory that recordings are kept in
/// (the frontend's `PATHS.DB.RECORDINGS`)
const RECORDINGS_FOLDER: &str = "recordings";

/// What became of a copy
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CopyOutcome {
    Copied,
    /// A file already has the destination's name; it was left as it is
    Exists,
}

/// Writes everything `source` gives into a file created at `to`, only if
/// nothing is there. If reading or writing fails midway, what was written is
/// cut back to nothing through the same handle (the name stays taken by an
/// empty file of this call's own) and the error says so.
fn write_to_new_file(source: &mut impl Read, to: &Path) -> Result<CopyOutcome, String> {
    let mut destination = match OpenOptions::new().write(true).create_new(true).open(to) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(CopyOutcome::Exists),
        Err(e) => return Err(format!("Could not create {:?}: {}", to, e)),
    };
    let copied = io::copy(source, &mut destination).and_then(|_| destination.sync_all());
    if let Err(e) = copied {
        let left = match destination.set_len(0) {
            Ok(()) => "the new file was left empty",
            Err(_) => "the new file is incomplete",
        };
        return Err(format!("Could not write {:?}: {} ({})", to, e, left));
    }
    Ok(CopyOutcome::Copied)
}

/// Copies `from` to `to` only if nothing is at `to`. A source that can't be
/// opened creates nothing.
fn copy_to_new_file(from: &Path, to: &Path) -> Result<CopyOutcome, String> {
    let mut source =
        File::open(from).map_err(|e| format!("Could not open {:?}: {}", from, e))?;
    write_to_new_file(&mut source, to)
}

/// A plain file name: one path component, naming a file in the folder it is
/// joined to and nothing above, below or beside it.
fn leaf_file_name(name: &str) -> Result<&str, String> {
    let is_leaf = !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':', '\0'])
        && Path::new(name).file_name().and_then(|leaf| leaf.to_str()) == Some(name);
    if is_leaf {
        Ok(name)
    } else {
        Err(format!("Not a plain file name: {:?}", name))
    }
}

/// Copies a recording's file on disk into the app's recordings folder as
/// `file_name`; `exists` means that name was taken and nothing was done.
#[tauri::command]
pub async fn copy_recording_file(
    app: AppHandle,
    from: String,
    file_name: String,
) -> Result<CopyOutcome, String> {
    let name = leaf_file_name(&file_name)?.to_owned();
    let to = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the recordings folder: {}", e))?
        .join(RECORDINGS_FOLDER)
        .join(name);
    tauri::async_runtime::spawn_blocking(move || copy_to_new_file(Path::new(&from), &to))
        .await
        .map_err(|e| format!("Could not copy the recording: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "recordings_fs_test_{}_{}",
            name,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn copies_into_a_file_it_creates() {
        let folder = temp_folder("copies");
        let (from, to) = (folder.join("source.wav"), folder.join("copy.wav"));
        let audio: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&from, &audio).unwrap();
        assert_eq!(copy_to_new_file(&from, &to), Ok(CopyOutcome::Copied));
        assert_eq!(std::fs::read(&to).unwrap(), audio);
        assert_eq!(std::fs::read(&from).unwrap(), audio);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn leaves_a_file_already_there_as_it_is() {
        let folder = temp_folder("exists");
        let (from, to) = (folder.join("source.wav"), folder.join("taken.wav"));
        std::fs::write(&from, b"the new recording").unwrap();
        // Larger, smaller or empty: never replaced
        for other in [&b"someone else's much longer audio file"[..], b"short", b""] {
            std::fs::write(&to, other).unwrap();
            assert_eq!(copy_to_new_file(&from, &to), Ok(CopyOutcome::Exists));
            assert_eq!(std::fs::read(&to).unwrap(), other);
        }
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_source_that_cannot_be_opened_creates_nothing() {
        let folder = temp_folder("nosource");
        let (from, to) = (folder.join("missing.wav"), folder.join("copy.wav"));
        let error = copy_to_new_file(&from, &to).unwrap_err();
        assert!(error.starts_with("Could not open"), "{}", error);
        assert!(!to.exists());
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_folder_that_is_not_there_is_an_error_not_a_taken_name() {
        let folder = temp_folder("nofolder");
        let from = folder.join("source.wav");
        std::fs::write(&from, b"audio").unwrap();
        let error = copy_to_new_file(&from, &folder.join("none").join("copy.wav")).unwrap_err();
        assert!(error.starts_with("Could not create"), "{}", error);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn only_a_plain_file_name_names_the_copy() {
        for name in ["V1StGXR8_Z5jdHi6B-myT.wav", "a.opus", "no extension"] {
            assert_eq!(leaf_file_name(name), Ok(name));
        }
        for name in [
            "",
            ".",
            "..",
            "../a.wav",
            "..\\a.wav",
            "sub/a.wav",
            "sub\\a.wav",
            "/a.wav",
            "\\a.wav",
            "C:a.wav",
            "C:\\Windows\\a.wav",
            "a.wav:stream",
            "a\0.wav",
        ] {
            assert!(leaf_file_name(name).is_err(), "{:?}", name);
        }
    }

    /// Gives some bytes, then fails
    struct Breaking(usize);
    impl Read for Breaking {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.0 == 0 {
                return Err(io::Error::new(io::ErrorKind::Other, "device gone"));
            }
            let count = self.0.min(buffer.len());
            buffer[..count].fill(7);
            self.0 -= count;
            Ok(count)
        }
    }

    #[test]
    fn a_copy_that_breaks_midway_leaves_its_own_file_empty() {
        let folder = temp_folder("breaks");
        let to = folder.join("copy.wav");
        let error = write_to_new_file(&mut Breaking(100_000), &to).unwrap_err();
        assert!(
            error.contains("device gone") && error.contains("left empty"),
            "{}",
            error
        );
        assert_eq!(std::fs::metadata(&to).unwrap().len(), 0);
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
