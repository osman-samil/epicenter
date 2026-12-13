//! A notice about a saved recording that opens it when clicked (Windows).
//!
//! The notification plugin's toasts can't tell the app they were clicked, so
//! a recording that waits for the user gets its own toast: a click brings up
//! the main window and names the recording to the frontend. The toast is
//! silent, as a sound could end up in the next recording's system audio.
//! Elsewhere the command reports that it can't, and the caller falls back to
//! the plugin's notification.

use serde::Serialize;
use tauri::AppHandle;

/// Sent to the main window when a recording notice is clicked
pub const RECORDING_NOTICE_ACTIVATED_EVENT: &str = "recording-notice-activated";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordingNoticeActivated {
    recording_id: String,
}

/// Shows the notice; an error means it was not shown.
#[tauri::command]
pub async fn show_recording_notice(
    app: AppHandle,
    title: String,
    body: String,
    recording_id: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let app_id = toast_app_id(&app)?;
        tauri::async_runtime::spawn_blocking(move || {
            show_toast(app, &app_id, &title, &body, recording_id)
        })
        .await
        .map_err(|e| format!("Could not show the notice: {}", e))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body, recording_id);
        Err("Recording notices are only available on Windows".to_string())
    }
}

#[cfg(windows)]
fn show_toast(
    app: AppHandle,
    app_id: &str,
    title: &str,
    body: &str,
    recording_id: String,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    use tauri_winrt_notification::{Duration, Toast};

    Toast::new(app_id)
        .title(title)
        .text1(body)
        .sound(None)
        .duration(Duration::Long)
        .on_activated(move |_action| {
            // Bringing the window up may fail; the frontend is told anyway
            if let Some(window) = app.get_webview_window("main") {
                if let Err(e) = window.show() {
                    log::warn!("Recording notice: could not show the window: {}", e);
                }
                if let Err(e) = window.unminimize() {
                    log::warn!("Recording notice: could not unminimize the window: {}", e);
                }
                if let Err(e) = window.set_focus() {
                    log::warn!("Recording notice: could not focus the window: {}", e);
                }
            } else {
                log::warn!("Recording notice: no main window");
            }
            let payload = RecordingNoticeActivated {
                recording_id: recording_id.clone(),
            };
            if let Err(e) = app.emit_to("main", RECORDING_NOTICE_ACTIVATED_EVENT, payload) {
                log::warn!("Recording notice: could not tell the window: {}", e);
            }
            Ok(())
        })
        .show()
        .map_err(|e| format!("Could not show the notice: {}", e))
}

/// The notification plugin's rule: the installed app's identifier, which its
/// shortcut registers; PowerShell's from a cargo build directory, where none
/// is registered.
#[cfg(windows)]
fn toast_app_id(app: &AppHandle) -> Result<String, String> {
    use std::path::MAIN_SEPARATOR as SEP;
    use tauri_winrt_notification::Toast;

    let exe = tauri::utils::platform::current_exe()
        .map_err(|e| format!("Could not find the app: {}", e))?;
    let dir = exe
        .parent()
        .map(|dir| dir.display().to_string())
        .unwrap_or_default();
    let in_build_dir = dir.ends_with(&format!("{SEP}target{SEP}debug"))
        || dir.ends_with(&format!("{SEP}target{SEP}release"));
    Ok(if in_build_dir {
        Toast::POWERSHELL_APP_ID.to_string()
    } else {
        app.config().identifier.clone()
    })
}
