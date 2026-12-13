use crate::recorder::engine::{Engine, RecordingQuality, WarningSink};
use crate::recorder::system_audio;
use crate::recorder::vad::{self, SpeechStats};
use crate::recorder::wav_writer::WavWriter;
use cpal::traits::{DeviceTrait, HostTrait};
use log::{debug, info, warn};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Simple result type using String for errors
pub type Result<T> = std::result::Result<T, String>;

/// Every recording is written as mono at this rate, whatever the devices
/// run at: transcription services expect 16 kHz speech, and more would only
/// make larger files
const SAMPLE_RATE: u32 = 16_000;

// The speech detector only runs at its own rate; at any other, recordings
// would silently go unmeasured
const _: () = assert!(SAMPLE_RATE == vad::SAMPLE_RATE);

/// Audio recording metadata - returned to frontend
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioRecording {
    pub audio_data: Vec<f32>, // Empty for file-based recording
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_seconds: f32,
    /// The recording that was stopped (its file is named after it)
    pub recording_id: String,
    pub file_path: Option<String>, // Path to the WAV file
    /// Length of that file on disk once it was closed (not what its header
    /// claims), so the frontend can work on it without reading it; None when
    /// it couldn't be read
    pub file_bytes: Option<u64>,
    /// Something went wrong while recording but the file is kept, e.g. a
    /// failed disk write that left the recording shorter
    pub warning: Option<String>,
    /// Source outages, lost audio and file errors, to keep with the recording
    pub quality: RecordingQuality,
    /// Speech found in the recording; None when the detector didn't run
    pub speech: Option<SpeechStats>,
}

/// The recording in progress, as the frontend can ask for it (e.g. after
/// its window was reloaded)
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentRecording {
    pub recording_id: String,
    pub captures_system_audio: bool,
    /// A failure (e.g. a full disk) stopped capture: nothing more is saved,
    /// and the recording only waits to be stopped
    pub capture_stopped: bool,
}

/// What `discard_unstarted` found
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnstartedOutcome {
    /// The session never began: it is closed and its file deleted
    Discarded,
    /// It did begin (the frontend missed the reply): left recording
    Recording,
    /// There was no session
    None,
}

/// An initialized session: devices open, file created. It records once
/// begun; the engine is single-use, so stop and cancel take the session.
struct Session {
    engine: Engine,
    file_path: PathBuf,
    recording_id: String,
    captures_system_audio: bool,
    begun: bool,
}

/// One recording session at a time. Every call that acts on a session names
/// the recording it means, checked under the same lock, so a late or
/// mistaken call never stops, cancels or replaces another recording.
pub struct RecorderState {
    session: Option<Session>,
}

/// A new session may replace one that never began recording (its start
/// failed or never came), but never a recording in progress
fn check_can_init(existing: Option<(&str, bool)>) -> Result<()> {
    match existing {
        Some((recording_id, true)) => Err(format!(
            "A recording is already in progress ({recording_id})"
        )),
        _ => Ok(()),
    }
}

/// The session must be the recording the caller means
fn check_expected(current: Option<&str>, expected: &str) -> Result<()> {
    match current {
        None => Err("No recording session initialized".to_string()),
        Some(id) if id != expected => Err(format!(
            "Recording {expected} is not the one in progress ({id})"
        )),
        Some(_) => Ok(()),
    }
}

impl RecorderState {
    pub fn new() -> Self {
        Self { session: None }
    }

    fn current_id(&self) -> Option<&str> {
        self.session.as_ref().map(|s| s.recording_id.as_str())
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
    /// the real reason if a stream cannot be started, and while another
    /// recording is in progress.
    pub fn init_session(
        &mut self,
        device_name: String,
        output_folder: PathBuf,
        recording_id: String,
        speech_model: Option<PathBuf>,
        on_warning: WarningSink,
    ) -> Result<()> {
        check_can_init(
            self.session
                .as_ref()
                .map(|s| (s.recording_id.as_str(), s.begun)),
        )?;
        // A session that never began holds no audio: discard it and its file
        if let Some(stale) = self.session.take() {
            warn!("Discarding session {} that never began", stale.recording_id);
            discard(stale);
        }

        let file_path = output_folder.join(format!("{}.wav", recording_id));
        let mut spec = system_audio::capture_spec(&device_name, SAMPLE_RATE);
        spec.speech_model = speech_model;
        let captures_system_audio = spec.system_audio;

        // Fails without touching a file that already exists
        let writer = WavWriter::new(file_path.clone(), spec.output_rate, 1)
            .map_err(|e| format!("Failed to create WAV file {:?}: {}", file_path, e))?;

        match Engine::start(spec, writer, on_warning) {
            Ok(engine) => {
                info!("Recording session initialized: {:?}", file_path);
                self.session = Some(Session {
                    engine,
                    file_path,
                    recording_id,
                    captures_system_audio,
                    begun: false,
                });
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

    /// Start recording: audio from this moment on is kept. Starting again
    /// does nothing, so capture stopped by a failure stays stopped.
    pub fn start_recording(&mut self, recording_id: &str) -> Result<()> {
        check_expected(self.current_id(), recording_id)?;
        let session = self.session.as_mut().expect("checked above");
        if session.begun {
            warn!("Recording {recording_id} already started");
            return Ok(());
        }
        session.engine.begin();
        session.begun = true;
        Ok(())
    }

    /// Stop recording - writes the rest of the audio and returns file info
    pub fn stop_recording(&mut self, recording_id: &str) -> Result<AudioRecording> {
        check_expected(self.current_id(), recording_id)?;
        // Taken, so a cancel arriving after this can't delete the finished
        // recording
        let session = self.session.take().expect("checked above");
        let finished = session.engine.stop();
        // Dropping joins the worker, so the file is closed before it is read
        drop(session.engine);
        let file_bytes = file_bytes(&session.file_path);
        let file_path = session.file_path.to_string_lossy().to_string();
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
            recording_id: session.recording_id,
            file_path: Some(file_path),
            file_bytes,
            warning,
            quality: finished.quality,
            speech: finished.speech,
        })
    }

    /// Cancel recording - discard the audio and delete the file. Nothing to
    /// cancel is not an error; another recording than the one meant is.
    pub fn cancel_recording(&mut self, recording_id: &str) -> Result<()> {
        if self.session.is_none() {
            return Ok(());
        }
        check_expected(self.current_id(), recording_id)?;
        let session = self.session.take().expect("checked above");
        if let Err(e) = session.engine.cancel() {
            warn!("Cancelling the recording engine failed: {}", e);
        }
        // The file has to be closed before Windows lets us delete it
        drop(session.engine);
        match std::fs::remove_file(&session.file_path) {
            Ok(()) => debug!("Deleted recording file: {:?}", session.file_path),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Failed to delete recording: {}", e)),
        }
        Ok(())
    }

    /// After an init or start the frontend saw fail (maybe only its reply was
    /// lost): throws the session away only if it is this recording and never
    /// began. One that did begin is left alone and reported, so the frontend
    /// can treat it as started instead of losing track of it.
    pub fn discard_unstarted(&mut self, recording_id: &str) -> Result<UnstartedOutcome> {
        if self.session.is_none() {
            return Ok(UnstartedOutcome::None);
        }
        check_expected(self.current_id(), recording_id)?;
        if self.session.as_ref().is_some_and(|s| s.begun) {
            return Ok(UnstartedOutcome::Recording);
        }
        discard(self.session.take().expect("checked above"));
        Ok(UnstartedOutcome::Discarded)
    }

    /// The recording in progress: begun and not yet stopped or cancelled,
    /// also after a failure stopped its capture (it still has to be stopped
    /// to keep what was saved)
    pub fn current_recording(&self) -> Option<CurrentRecording> {
        self.session
            .as_ref()
            .filter(|s| s.begun)
            .map(|s| CurrentRecording {
                recording_id: s.recording_id.clone(),
                captures_system_audio: s.captures_system_audio,
                capture_stopped: !s.engine.is_recording(),
            })
    }

    /// Get current recording ID if a recording is in progress
    pub fn get_current_recording_id(&self) -> Option<String> {
        self.current_recording().map(|r| r.recording_id)
    }
}

/// Length on disk of a recording's closed file. None (logged) when it can't
/// be told, or when the path isn't a regular file.
fn file_bytes(path: &Path) -> Option<u64> {
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => Some(metadata.len()),
        Ok(_) => {
            warn!("Not a regular file: {:?}", path);
            None
        }
        Err(e) => {
            warn!("Could not read the length of {:?}: {}", path, e);
            None
        }
    }
}

/// Throws away a session that never began: closes its devices and deletes
/// the file it created (only a header)
fn discard(session: Session) {
    if let Err(e) = session.engine.cancel() {
        warn!("Cancelling the recording engine failed: {}", e);
    }
    drop(session.engine);
    if let Err(e) = std::fs::remove_file(&session.file_path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            warn!("Failed to remove unused {:?}: {}", session.file_path, e);
        }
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
    fn only_a_session_that_never_began_can_be_replaced() {
        assert!(check_can_init(None).is_ok());
        assert!(check_can_init(Some(("old", false))).is_ok());
        let error = check_can_init(Some(("meeting", true))).unwrap_err();
        assert!(error.contains("meeting"), "{error}");
    }

    #[test]
    fn calls_must_name_the_session_in_progress() {
        assert!(check_expected(Some("a"), "a").is_ok());
        let error = check_expected(Some("a"), "b").unwrap_err();
        assert!(error.contains('a') && error.contains('b'), "{error}");
        assert!(check_expected(None, "a").is_err());

        let mut recorder = RecorderState::new();
        assert_eq!(recorder.discard_unstarted("a"), Ok(UnstartedOutcome::None));
        assert!(recorder.start_recording("a").is_err());
        assert!(recorder.stop_recording("a").is_err());
        // Nothing to cancel is fine
        assert!(recorder.cancel_recording("a").is_ok());
        assert!(recorder.current_recording().is_none());
    }

    #[test]
    fn file_bytes_is_the_length_on_disk_of_a_regular_file() {
        let folder = temp_folder("file_bytes");
        let path = folder.join("r.wav");
        std::fs::write(&path, vec![7u8; 64_044]).unwrap();
        assert_eq!(file_bytes(&path), Some(64_044));
        std::fs::write(&path, b"").unwrap();
        assert_eq!(file_bytes(&path), Some(0));
        // No file, or something that isn't one: no length to rely on
        assert_eq!(file_bytes(&folder.join("missing.wav")), None);
        assert_eq!(file_bytes(&folder), None);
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
