use crate::recorder::engine::{Warning, WarningSink};
use crate::recorder::recorder::{
    AudioRecording, CurrentRecording, RecorderState, Result, UnstartedOutcome,
};
use log::{debug, error, info, warn};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::path::BaseDirectory;
use tauri::{Emitter, Manager, State};

/// The speech detector's model, bundled as a resource (tauri.conf.json)
const SPEECH_MODEL_RESOURCE: &str = "resources/silero_vad_v5.onnx";

/// Event carrying a `RecorderWarning` about a problem during recording
pub const RECORDER_WARNING_EVENT: &str = "recorder-warning";

/// Payload of `RECORDER_WARNING_EVENT`. Names its recording, so a warning that
/// arrives late is never taken for a newer recording's.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecorderWarning {
    recording_id: String,
    message: String,
    /// Capture has stopped because nothing more can be saved; the frontend
    /// stops the recording so what was saved is kept
    fatal: bool,
}

/// Application state containing the recorder
pub struct AppData {
    pub recorder: Mutex<RecorderState>,
}

impl AppData {
    pub fn new() -> Self {
        Self {
            recorder: Mutex::new(RecorderState::new()),
        }
    }
}

#[tauri::command]
pub async fn enumerate_recording_devices(state: State<'_, AppData>) -> Result<Vec<String>> {
    debug!("Enumerating recording devices");
    let recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.enumerate_devices()
}

#[tauri::command]
pub async fn init_recording_session(
    device_identifier: String,
    recording_id: String,
    output_folder: String,
    sample_rate: Option<u32>,
    state: State<'_, AppData>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    info!(
        "Initializing recording session: device={}, id={}, folder={}, sample_rate={:?}",
        device_identifier, recording_id, output_folder, sample_rate
    );

    // Use the provided output folder
    let recordings_dir = PathBuf::from(output_folder);

    // Create the directory if it doesn't exist
    if !recordings_dir.exists() {
        std::fs::create_dir_all(&recordings_dir)
            .map_err(|e| format!("Failed to create output folder: {}", e))?;
    }

    // Validate it's a directory (not a file)
    if !recordings_dir.is_dir() {
        return Err(format!(
            "Output path is not a directory: {:?}",
            recordings_dir
        ));
    }

    // The speech detector's model ships with the app; without it the
    // recording goes on and its result says no detector ran
    let speech_model = match app_handle
        .path()
        .resolve(SPEECH_MODEL_RESOURCE, BaseDirectory::Resource)
    {
        Ok(path) if path.is_file() => Some(path),
        Ok(path) => {
            warn!("Speech detector model not found at {:?}", path);
            None
        }
        Err(e) => {
            warn!("Could not locate the speech detector model: {}", e);
            None
        }
    };

    // Problems during the recording (a device dropping out, a failed disk
    // write) reach the frontend as events; it shows them as notifications
    let warning_recording_id = recording_id.clone();
    let on_warning: WarningSink = Box::new(move |Warning { message, fatal }: Warning| {
        let warning = RecorderWarning {
            recording_id: warning_recording_id.clone(),
            message,
            fatal,
        };
        if let Err(e) = app_handle.emit(RECORDER_WARNING_EVENT, &warning) {
            error!("Failed to send recorder warning '{}': {}", warning.message, e);
        }
    });

    // Initialize the session with optional sample rate
    let mut recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.init_session(
        device_identifier,
        recordings_dir,
        recording_id,
        sample_rate,
        speech_model,
        on_warning,
    )
}

// Start, stop and cancel name the recording they mean; the recorder checks
// it under the same lock, so a late call can't act on another recording

#[tauri::command]
pub async fn start_recording(recording_id: String, state: State<'_, AppData>) -> Result<()> {
    info!("Starting recording {}", recording_id);
    let mut recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.start_recording(&recording_id)
}

#[tauri::command]
pub async fn stop_recording(
    recording_id: String,
    state: State<'_, AppData>,
) -> Result<AudioRecording> {
    info!("Stopping recording {}", recording_id);
    let mut recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.stop_recording(&recording_id)
}

#[tauri::command]
pub async fn cancel_recording(recording_id: String, state: State<'_, AppData>) -> Result<()> {
    info!("Cancelling recording {}", recording_id);
    let mut recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.cancel_recording(&recording_id)
}

/// After an init or start the frontend saw fail: closes the session only if
/// it is this recording and never began (see `discard_unstarted`)
#[tauri::command]
pub async fn discard_unstarted_session(
    recording_id: String,
    state: State<'_, AppData>,
) -> Result<UnstartedOutcome> {
    info!("Discarding unstarted session {}", recording_id);
    let mut recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    recorder.discard_unstarted(&recording_id)
}

/// The recording in progress, so a reloaded window can pick it up again
#[tauri::command]
pub async fn get_current_recording(state: State<'_, AppData>) -> Result<Option<CurrentRecording>> {
    let recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    Ok(recorder.current_recording())
}

#[tauri::command]
pub async fn get_current_recording_id(state: State<'_, AppData>) -> Result<Option<String>> {
    debug!("Getting current recording ID");
    let recorder = state
        .recorder
        .lock()
        .map_err(|e| format!("Failed to lock recorder: {}", e))?;
    Ok(recorder.get_current_recording_id())
}
