use crate::recorder::engine::{Engine, RecordingQuality, WarningSink};
use crate::recorder::system_audio;
use crate::recorder::wav_writer::WavWriter;
use cpal::traits::{DeviceTrait, HostTrait};
use log::{debug, info, warn};
use serde::Serialize;
use std::path::PathBuf;

/// Simple result type using String for errors
pub type Result<T> = std::result::Result<T, String>;

/// Every recording is written as mono at this rate unless the frontend asks
/// for another one; transcription services expect 16 kHz speech
const DEFAULT_SAMPLE_RATE: u32 = 16_000;

/// Audio recording metadata - returned to frontend
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioRecording {
    pub audio_data: Vec<f32>, // Empty for file-based recording
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_seconds: f32,
    pub file_path: Option<String>, // Path to the WAV file
    /// Something went wrong while recording but the file is kept, e.g. a
    /// failed disk write that left the recording shorter
    pub warning: Option<String>,
    /// Source outages, lost audio and file errors, to keep with the recording
    pub quality: RecordingQuality,
}

/// One recording session at a time. The engine is single-use: stop, cancel
/// and close all take it, so a finished session can never be restarted.
pub struct RecorderState {
    engine: Option<Engine>,
    file_path: Option<PathBuf>,
}

impl RecorderState {
    pub fn new() -> Self {
        Self {
            engine: None,
            file_path: None,
        }
    }

    /// List recording devices by name: microphones, then the system audio
    /// entries (see `system_audio`)
    pub fn enumerate_devices(&self) -> Result<Vec<String>> {
        let host = cpal::default_host();
        let mut devices: Vec<String> = host
            .input_devices()
            .map_err(|e| format!("Failed to get input devices: {}", e))?
            .filter_map(|device| device.name().ok())
            .collect();

        let extra = system_audio::extra_device_names(&devices);
        devices.extend(extra);

        Ok(devices)
    }

    /// Opens the devices and starts capturing (not yet recording). Fails with
    /// the real reason if a stream cannot be started.
    pub fn init_session(
        &mut self,
        device_name: String,
        output_folder: PathBuf,
        recording_id: String,
        preferred_sample_rate: Option<u32>,
        on_warning: WarningSink,
    ) -> Result<()> {
        // Clean up any existing session
        self.close_session()?;

        let file_path = output_folder.join(format!("{}.wav", recording_id));
        let spec = system_audio::capture_spec(
            &device_name,
            preferred_sample_rate.unwrap_or(DEFAULT_SAMPLE_RATE),
        );

        // Fails without touching a file that already exists
        let writer = WavWriter::new(file_path.clone(), spec.output_rate, 1)
            .map_err(|e| format!("Failed to create WAV file {:?}: {}", file_path, e))?;

        match Engine::start(spec, writer, on_warning) {
            Ok(engine) => {
                info!("Recording session initialized: {:?}", file_path);
                self.engine = Some(engine);
                self.file_path = Some(file_path);
                Ok(())
            }
            Err(e) => {
                // This call created the file and the engine has dropped its
                // writer, so don't leave the empty file behind
                if let Err(remove_error) = std::fs::remove_file(&file_path) {
                    if remove_error.kind() != std::io::ErrorKind::NotFound {
                        warn!("Failed to remove unused {:?}: {}", file_path, remove_error);
                    }
                }
                Err(e)
            }
        }
    }

    /// Start recording: audio from this moment on is kept
    pub fn start_recording(&mut self) -> Result<()> {
        let engine = self
            .engine
            .as_ref()
            .ok_or_else(|| "No recording session initialized".to_string())?;
        engine.begin();
        Ok(())
    }

    /// Stop recording - writes the rest of the audio and returns file info
    pub fn stop_recording(&mut self) -> Result<AudioRecording> {
        let engine = self
            .engine
            .take()
            .ok_or_else(|| "No recording session initialized".to_string())?;
        let finished = engine.stop();
        // Dropping joins the worker, so the file is closed before it is read
        drop(engine);
        // Taken, so a cancel arriving after this can't delete the finished
        // recording
        let file_path = self
            .file_path
            .take()
            .map(|p| p.to_string_lossy().to_string());
        let finished = finished?;
        info!(
            "Recording stopped: {:.2}s, file: {:?}",
            finished.duration_seconds, file_path
        );

        let warning = finished
            .quality
            .write_error
            .clone()
            .or_else(|| finished.quality.finalize_error.clone());
        Ok(AudioRecording {
            audio_data: Vec::new(),
            sample_rate: finished.sample_rate,
            channels: 1,
            duration_seconds: finished.duration_seconds,
            file_path,
            warning,
            quality: finished.quality,
        })
    }

    /// Cancel recording - discard the audio and delete the file
    pub fn cancel_recording(&mut self) -> Result<()> {
        if let Some(engine) = self.engine.take() {
            if let Err(e) = engine.cancel() {
                warn!("Cancelling the recording engine failed: {}", e);
            }
            // The file has to be closed before Windows lets us delete it
            drop(engine);
        }

        if let Some(file_path) = self.file_path.take() {
            match std::fs::remove_file(&file_path) {
                Ok(()) => debug!("Deleted recording file: {:?}", file_path),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Failed to delete recording: {}", e)),
            }
        }
        Ok(())
    }

    /// Close the recording session. A recording that was never stopped keeps
    /// what was captured up to now.
    pub fn close_session(&mut self) -> Result<()> {
        if let Some(engine) = self.engine.take() {
            drop(engine);
        }
        self.file_path = None;
        debug!("Recording session closed");
        Ok(())
    }

    /// Get current recording ID if actively recording
    pub fn get_current_recording_id(&self) -> Option<String> {
        if !self.engine.as_ref().is_some_and(Engine::is_recording) {
            return None;
        }
        self.file_path
            .as_ref()
            .and_then(|path| path.file_stem())
            .and_then(|stem| stem.to_str())
            .map(|s| s.to_string())
    }
}

impl Drop for RecorderState {
    fn drop(&mut self) {
        let _ = self.close_session();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "recorder_test_{}_{}",
            name,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn init(recorder: &mut RecorderState, device: &str, folder: &PathBuf, id: &str) -> Result<()> {
        recorder.init_session(
            device.to_string(),
            folder.clone(),
            id.to_string(),
            None,
            Box::new(|_| {}),
        )
    }

    #[test]
    fn keeps_an_existing_file_with_the_same_id() {
        let folder = temp_folder("existing");
        let path = folder.join("taken.wav");
        std::fs::write(&path, b"earlier recording").unwrap();

        let mut recorder = RecorderState::new();
        assert!(init(&mut recorder, "default", &folder, "taken").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"earlier recording");
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn removes_its_new_file_when_the_device_cannot_start() {
        let folder = temp_folder("missing_device");
        let mut recorder = RecorderState::new();
        let error = init(&mut recorder, "No Such Microphone 7f3a", &folder, "fresh").unwrap_err();
        assert!(error.contains("not found"), "{error}");
        assert!(!folder.join("fresh.wav").exists());
        assert!(recorder.get_current_recording_id().is_none());
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
