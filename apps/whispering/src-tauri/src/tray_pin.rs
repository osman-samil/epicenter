//! Pins the tray icon next to the clock, or not, as chosen in the installer.
//!
//! Windows 11 keeps that choice in the registry, in a key it makes when the
//! icon is first shown. So the installer (`nsis/options.nsh`) only leaves a
//! note, which is applied and removed here once the key is there.

use std::thread::sleep;
use std::time::{Duration, Instant};
use windows_registry::CURRENT_USER;

const ICONS_KEY: &str = r"Control Panel\NotifyIconSettings";
const NOTE: &str = "PinTrayIcon";

/// How long the icon may take to be shown: the taskbar can come late when the
/// app starts with Windows. The note stays for the next start otherwise.
const ICON_WAIT: Duration = Duration::from_secs(60);

/// Applies the installer's note, if there is one. To be called once the tray
/// icon is made; returns right away.
///
/// `app_key` is where the installer keeps what it has to remember:
/// `Software\<publisher>\<product name>`.
pub fn apply_installer_choice(app_key: String) {
    std::thread::spawn(move || {
        if let Err(e) = apply(&app_key, ICON_WAIT) {
            log::warn!("[tray] the installer's choice about the icon not applied: {e}");
        }
    });
}

/// Whether there was a note and it could be applied.
pub fn apply(app_key: &str, wait: Duration) -> Result<bool, String> {
    let Ok(note) = CURRENT_USER.open(app_key).and_then(|key| key.get_u32(NOTE)) else {
        return Ok(false);
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy().to_lowercase();

    let deadline = Instant::now() + wait;
    while !set_pinned(&exe, note.min(1)).map_err(|e| e.to_string())? {
        if Instant::now() >= deadline {
            return Ok(false);
        }
        sleep(Duration::from_millis(500));
    }
    CURRENT_USER
        .options()
        .write()
        .open(app_key)
        .and_then(|key| key.remove_value(NOTE))
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// False when Windows doesn't know an icon of `exe` (lowercase) yet.
fn set_pinned(exe: &str, pinned: u32) -> windows_registry::Result<bool> {
    // Not there before Windows 11
    let Ok(icons) = CURRENT_USER.open(ICONS_KEY) else {
        return Ok(false);
    };
    let mut found = false;
    for name in icons.keys()? {
        let Ok(path) = icons
            .open(&name)
            .and_then(|icon| icon.get_string("ExecutablePath"))
        else {
            continue;
        };
        if path.to_lowercase() == exe {
            icons
                .options()
                .write()
                .open(&name)?
                .set_u32("IsPromoted", pinned)?;
            found = true;
        }
    }
    Ok(found)
}
