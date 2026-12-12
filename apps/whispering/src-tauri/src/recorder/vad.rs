//! Speech detection with Silero VAD v5, run on each source while recording.
//!
//! The microphone and the system audio are analysed apart, window by window
//! on the shared 16 kHz timeline, so the result can tell speech heard only on
//! the microphone (people in the room, the user dictating) from speech coming
//! out of the computer (a call, a video). Only counts are kept: memory stays
//! the same however long the recording.
//!
//! The model is run as Silero's own wrapper runs it: 512-sample windows, each
//! preceded by the 64 samples before it, the recurrent state carried from one
//! window to the next. A source counts as speaking from a window whose
//! probability reaches 0.5 until one falls below 0.35.

use log::warn;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use ort::session::Session;
use ort::value::Tensor;

/// The rate the detector works at (the recorder's output rate)
pub const SAMPLE_RATE: u32 = 16_000;
const WINDOW: usize = 512;
const CONTEXT: usize = 64;
const STATE_LEN: usize = 2 * 128;
const SPEECH_ON: f32 = 0.5;
const SPEECH_OFF: f32 = 0.35;
const WINDOW_SECONDS: f64 = WINDOW as f64 / SAMPLE_RATE as f64;

/// A loaded Silero VAD v5 model
pub struct SileroModel {
    session: Session,
}

impl SileroModel {
    pub fn load(path: &Path) -> Result<Self, String> {
        let session = Session::builder()
            .and_then(|b| b.with_intra_threads(1))
            .and_then(|b| b.with_inter_threads(1))
            .and_then(|b| b.commit_from_file(path))
            .map_err(|e| {
                format!(
                    "Could not load the speech detector ({}): {}",
                    path.display(),
                    e
                )
            })?;
        Ok(Self { session })
    }

    /// Speech probability of one window (with its context before it); the
    /// state is replaced only by a valid one. Anything unexpected from the
    /// model is an error, never a panic: the app aborts on panic, which would
    /// end the recording.
    fn probability(&mut self, input: &[f32], state: &mut [f32]) -> Result<f32, String> {
        debug_assert_eq!(input.len(), CONTEXT + WINDOW);
        let failed = |e: ort::Error| format!("Speech detector failed: {}", e);
        let input =
            Tensor::from_array(([1usize, CONTEXT + WINDOW], input.to_vec())).map_err(failed)?;
        let state_in = Tensor::from_array(([2usize, 1, 128], state.to_vec())).map_err(failed)?;
        let rate = Tensor::from_array(((), vec![SAMPLE_RATE as i64])).map_err(failed)?;
        let outputs = self
            .session
            .run(ort::inputs![
                "input" => input,
                "state" => state_in,
                "sr" => rate,
            ])
            .map_err(failed)?;
        let output = |name: &str| -> Result<&[f32], String> {
            let value = outputs
                .get(name)
                .ok_or_else(|| format!("Speech detector gave no \"{}\"", name))?;
            let (_, data) = value.try_extract_tensor::<f32>().map_err(failed)?;
            Ok(data)
        };
        let probability = checked_output(output("output")?, output("stateN")?)?;
        state.copy_from_slice(output("stateN")?);
        Ok(probability)
    }
}

/// The probability from the model's outputs, if they are what Silero v5
/// gives: one finite probability and a state of the expected size with only
/// finite values.
fn checked_output(probability: &[f32], next_state: &[f32]) -> Result<f32, String> {
    let probability = match probability {
        [p] if p.is_finite() => *p,
        other => {
            return Err(format!(
                "Speech detector gave an unexpected probability: {:?}",
                other
            ))
        }
    };
    if next_state.len() != STATE_LEN || !next_state.iter().all(|v| v.is_finite()) {
        return Err(format!(
            "Speech detector gave an unexpected state ({} values)",
            next_state.len()
        ));
    }
    Ok(probability)
}

/// The model kept between recordings (with the file it came from), so only
/// the first one loads it. A recording takes it out and puts it back when
/// done; the lock is only ever held for that, never while loading or running.
static CACHED_MODEL: Mutex<Option<(PathBuf, SileroModel)>> = Mutex::new(None);

/// The model cached from this file, or a newly loaded one
pub fn take_model(path: &Path) -> Result<SileroModel, String> {
    let cached = CACHED_MODEL.lock().ok().and_then(|mut slot| {
        let same_file = slot.as_ref().is_some_and(|(from, _)| from == path);
        if same_file {
            slot.take().map(|(_, model)| model)
        } else {
            None
        }
    });
    match cached {
        Some(model) => Ok(model),
        None => SileroModel::load(path),
    }
}

/// Keeps the model loaded from `path` for the next recording
pub fn return_model(path: &Path, model: SileroModel) {
    if let Ok(mut slot) = CACHED_MODEL.lock() {
        *slot = Some((path.to_path_buf(), model));
    }
}

/// One source's running detector: its own state, context and speaking flag,
/// fresh for every recording
struct SourceDetector {
    state: Vec<f32>,
    input: Vec<f32>,
    speaking: bool,
}

impl SourceDetector {
    fn new() -> Self {
        Self {
            state: vec![0.0; STATE_LEN],
            input: vec![0.0; CONTEXT + WINDOW],
            speaking: false,
        }
    }

    /// Whether the source is speaking in this window
    fn step(&mut self, model: &mut SileroModel, window: &[f32]) -> Result<bool, String> {
        // The previous window's last samples become this one's context
        self.input.copy_within(WINDOW.., 0);
        self.input[CONTEXT..].copy_from_slice(window);
        let probability = model.probability(&self.input, &mut self.state)?;
        self.speaking = if self.speaking {
            probability >= SPEECH_OFF
        } else {
            probability >= SPEECH_ON
        };
        Ok(self.speaking)
    }
}

/// What the speech detector found in a recording
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStats {
    /// Audio analysed (whole windows)
    pub analyzed_seconds: f64,
    /// Windows where any source speaks
    pub speech_seconds: f64,
    pub mic_speech_seconds: f64,
    pub system_speech_seconds: f64,
    /// Windows where the microphone speaks and the system audio doesn't
    pub mic_only_speech_seconds: f64,
    /// False when part of the recording wasn't analysed (the detector fell
    /// behind, failed, or didn't finish in time)
    pub complete: bool,
}

/// Counts speech window by window for the microphone and the system audio
/// on one timeline
pub struct SpeechCounter {
    mic: Option<SourceDetector>,
    system: Option<SourceDetector>,
    pending_mic: Vec<f32>,
    pending_system: Vec<f32>,
    windows: u64,
    speech: u64,
    mic_speech: u64,
    system_speech: u64,
    mic_only: u64,
}

impl SpeechCounter {
    pub fn new(has_mic: bool, has_system: bool) -> Self {
        Self {
            mic: has_mic.then(SourceDetector::new),
            system: has_system.then(SourceDetector::new),
            pending_mic: Vec::with_capacity(WINDOW * 2),
            pending_system: Vec::with_capacity(WINDOW * 2),
            windows: 0,
            speech: 0,
            mic_speech: 0,
            system_speech: 0,
            mic_only: 0,
        }
    }

    /// Adds the next stretch of the timeline: the microphone's and the
    /// system audio's samples for the same time (a source this counter
    /// doesn't have is ignored). Windows are cut at the same points for both.
    pub fn push(
        &mut self,
        model: &mut SileroModel,
        mic: &[f32],
        system: &[f32],
    ) -> Result<(), String> {
        let len = if self.mic.is_some() && self.system.is_some() {
            debug_assert_eq!(mic.len(), system.len());
            mic.len().min(system.len())
        } else if self.mic.is_some() {
            mic.len()
        } else {
            system.len()
        };
        if self.mic.is_some() {
            self.pending_mic.extend_from_slice(&mic[..len]);
        }
        if self.system.is_some() {
            self.pending_system.extend_from_slice(&system[..len]);
        }

        let mut start = 0;
        while self.pending_len() - start >= WINDOW {
            let range = start..start + WINDOW;
            let mic_speaks = match self.mic.as_mut() {
                Some(detector) => detector.step(model, &self.pending_mic[range.clone()])?,
                None => false,
            };
            let system_speaks = match self.system.as_mut() {
                Some(detector) => detector.step(model, &self.pending_system[range])?,
                None => false,
            };
            self.windows += 1;
            self.speech += u64::from(mic_speaks || system_speaks);
            self.mic_speech += u64::from(mic_speaks);
            self.system_speech += u64::from(system_speaks);
            self.mic_only += u64::from(mic_speaks && !system_speaks);
            start += WINDOW;
        }
        self.pending_mic.drain(..start.min(self.pending_mic.len()));
        self.pending_system
            .drain(..start.min(self.pending_system.len()));
        Ok(())
    }

    fn pending_len(&self) -> usize {
        if self.mic.is_some() {
            self.pending_mic.len()
        } else {
            self.pending_system.len()
        }
    }

    pub fn stats(&self, complete: bool) -> SpeechStats {
        let seconds = |windows: u64| windows as f64 * WINDOW_SECONDS;
        SpeechStats {
            analyzed_seconds: seconds(self.windows),
            speech_seconds: seconds(self.speech),
            mic_speech_seconds: seconds(self.mic_speech),
            system_speech_seconds: seconds(self.system_speech),
            mic_only_speech_seconds: seconds(self.mic_only),
            complete,
        }
    }
}

/// Audio is handed to the detector in batches of this many samples
const FEED_BATCH: usize = SAMPLE_RATE as usize / 4;
/// Batches that may wait for the detector (30 s): room for the first model
/// load, after which it keeps up easily
const FEED_CAPACITY: usize = 120;

type Loader = Box<dyn FnOnce() -> Result<SileroModel, String> + Send>;

/// Runs the speech detector beside a recording, on its own thread, so the
/// recording never waits for it: audio that can't be handed over in time is
/// left out and the result marked incomplete.
pub struct SpeechFeed {
    sender: Option<SyncSender<(Vec<f32>, Vec<f32>)>>,
    result: Receiver<Option<SpeechStats>>,
    batch_mic: Vec<f32>,
    batch_system: Vec<f32>,
    lost: bool,
}

impl SpeechFeed {
    /// Starts the detector for a recording with these sources, at
    /// `SAMPLE_RATE`.
    pub fn start(model: PathBuf, has_mic: bool, has_system: bool) -> Self {
        let load_from = model.clone();
        Self::start_with(
            Box::new(move || take_model(&load_from)),
            Some(model),
            has_mic,
            has_system,
            FEED_CAPACITY,
        )
    }

    /// `keep`: the file the model came from, to cache it for the next
    /// recording (None: not cached)
    fn start_with(
        load: Loader,
        keep: Option<PathBuf>,
        has_mic: bool,
        has_system: bool,
        capacity: usize,
    ) -> Self {
        let (sender, audio) = mpsc::sync_channel::<(Vec<f32>, Vec<f32>)>(capacity);
        let (result_tx, result) = mpsc::channel();
        let spawned = thread::Builder::new()
            .name("speech-detector".into())
            .spawn(move || {
                let mut model = match load() {
                    Ok(model) => model,
                    Err(e) => {
                        // Not run: the recording goes on, its result says so
                        warn!("{}", e);
                        let _ = result_tx.send(None);
                        return;
                    }
                };
                let mut counter = SpeechCounter::new(has_mic, has_system);
                let mut failed = false;
                for (mic, system) in audio {
                    if failed {
                        continue;
                    }
                    if let Err(e) = counter.push(&mut model, &mic, &system) {
                        warn!("{}", e);
                        failed = true;
                    }
                }
                let _ = result_tx.send(Some(counter.stats(!failed)));
                // A model that misbehaved isn't kept for the next recording
                if let (false, Some(path)) = (failed, keep) {
                    return_model(&path, model);
                }
            });
        if let Err(e) = spawned {
            warn!("Could not start the speech detector: {}", e);
        }
        Self {
            sender: Some(sender),
            result,
            batch_mic: Vec::with_capacity(FEED_BATCH),
            batch_system: Vec::with_capacity(FEED_BATCH),
            lost: false,
        }
    }

    /// Adds the next stretch of the recording: the microphone's and the
    /// system audio's samples for the same time (one may be empty when the
    /// recording doesn't have that source).
    pub fn feed(&mut self, mic: &[f32], system: &[f32]) {
        // Batches never exceed FEED_BATCH, however much arrives at once, so
        // the channel never holds more than its 30 s
        let len = mic.len().max(system.len());
        let mut at = 0;
        while at < len {
            let filled = self.batch_mic.len().max(self.batch_system.len());
            let take = (FEED_BATCH - filled).min(len - at);
            let part = |samples: &[f32]| -> std::ops::Range<usize> {
                at.min(samples.len())..(at + take).min(samples.len())
            };
            self.batch_mic.extend_from_slice(&mic[part(mic)]);
            self.batch_system.extend_from_slice(&system[part(system)]);
            at += take;
            if filled + take >= FEED_BATCH {
                self.send_batch();
            }
        }
    }

    fn send_batch(&mut self) {
        if self.batch_mic.is_empty() && self.batch_system.is_empty() {
            return;
        }
        let batch = (
            std::mem::replace(&mut self.batch_mic, Vec::with_capacity(FEED_BATCH)),
            std::mem::replace(&mut self.batch_system, Vec::with_capacity(FEED_BATCH)),
        );
        let Some(sender) = self.sender.as_ref() else {
            return;
        };
        match sender.try_send(batch) {
            Ok(()) => {}
            // Behind (still loading, say), or not running at all
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.lost = true;
            }
        }
    }

    /// Hands over the rest and waits up to `wait` for the result. None when
    /// the detector couldn't run; incomplete when audio was left out, it
    /// failed, or it didn't finish in time.
    pub fn finish(mut self, wait: Duration) -> Option<SpeechStats> {
        self.send_batch();
        drop(self.sender.take());
        match self.result.recv_timeout(wait) {
            Ok(Some(mut stats)) => {
                stats.complete &= !self.lost;
                Some(stats)
            }
            Ok(None) => None,
            // Still at it (a model load that hangs, say): incomplete
            Err(RecvTimeoutError::Timeout) => Some(SpeechStats::default()),
            // Never ran (its thread couldn't start)
            Err(RecvTimeoutError::Disconnected) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// The test harness (dev-harness/recorder-check) points these at the
    /// model and the fixtures; without them the tests have nothing to run
    const MODEL: Option<&str> = option_env!("SILERO_MODEL");
    const FIXTURES: Option<&str> = option_env!("VAD_FIXTURES");

    /// Tests that use the shared model cache run one at a time
    static CACHE_TESTS: Mutex<()> = Mutex::new(());

    fn ready() -> bool {
        let ready = MODEL.is_some() && FIXTURES.is_some();
        if !ready {
            eprintln!("SILERO_MODEL / VAD_FIXTURES not set: skipped");
        }
        ready
    }
    fn model_path() -> PathBuf {
        PathBuf::from(MODEL.unwrap())
    }
    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(FIXTURES.unwrap()).join(name)
    }

    /// A float WAV written by make_ref.py (44-byte header, f32 samples)
    fn read_f32_wav(path: &Path) -> Vec<f32> {
        let bytes = std::fs::read(path).unwrap();
        bytes[44..]
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect()
    }

    struct Reference {
        probs_mic: Vec<f32>,
        probs_sys: Vec<f32>,
        stats: SpeechStats,
    }

    fn reference() -> Reference {
        let text = std::fs::read_to_string(fixture("vad_ref.json")).unwrap();
        let number = |key: &str| -> f64 {
            let at = text.find(&format!("\"{}\": ", key)).unwrap() + key.len() + 4;
            let end = text[at..].find([',', '}']).unwrap();
            text[at..at + end].trim().parse().unwrap()
        };
        let list = |key: &str| -> Vec<f32> {
            let at = text.find(&format!("\"{}\": [", key)).unwrap() + key.len() + 5;
            let end = text[at..].find(']').unwrap();
            text[at..at + end]
                .split(',')
                .map(|v| v.trim().parse().unwrap())
                .collect()
        };
        Reference {
            probs_mic: list("probsMic"),
            probs_sys: list("probsSys"),
            stats: SpeechStats {
                analyzed_seconds: number("analyzedSeconds"),
                speech_seconds: number("speechSeconds"),
                mic_speech_seconds: number("micSpeechSeconds"),
                system_speech_seconds: number("systemSpeechSeconds"),
                mic_only_speech_seconds: number("micOnlySpeechSeconds"),
                complete: true,
            },
        }
    }

    fn probabilities(model: &mut SileroModel, samples: &[f32]) -> Vec<f32> {
        let mut detector = SourceDetector::new();
        samples
            .chunks_exact(WINDOW)
            .map(|window| {
                detector.input.copy_within(WINDOW.., 0);
                detector.input[CONTEXT..].copy_from_slice(window);
                model
                    .probability(&detector.input, &mut detector.state)
                    .unwrap()
            })
            .collect()
    }

    fn count(model: &mut SileroModel, mic: &[f32], sys: &[f32], chunks: &[usize]) -> SpeechStats {
        let mut counter = SpeechCounter::new(true, true);
        let mut at = 0;
        let mut i = 0;
        while at < mic.len() {
            let n = chunks[i % chunks.len()].min(mic.len() - at);
            counter
                .push(model, &mic[at..at + n], &sys[at..at + n])
                .unwrap();
            at += n;
            i += 1;
        }
        counter.stats(true)
    }

    fn close(a: &SpeechStats, b: &SpeechStats, windows: f64) -> bool {
        let tolerance = windows * WINDOW_SECONDS + 1e-9;
        (a.analyzed_seconds - b.analyzed_seconds).abs() < 1e-9
            && (a.speech_seconds - b.speech_seconds).abs() <= tolerance
            && (a.mic_speech_seconds - b.mic_speech_seconds).abs() <= tolerance
            && (a.system_speech_seconds - b.system_speech_seconds).abs() <= tolerance
            && (a.mic_only_speech_seconds - b.mic_only_speech_seconds).abs() <= tolerance
    }

    #[test]
    fn probabilities_match_the_python_reference() {
        if !ready() {
            return;
        }
        let reference = reference();
        let mut model = SileroModel::load(&model_path()).unwrap();
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let sys = read_f32_wav(&fixture("vad_sys.wav"));
        assert_eq!(mic.len(), sys.len());
        for (ours, theirs) in [
            (probabilities(&mut model, &mic), &reference.probs_mic),
            (probabilities(&mut model, &sys), &reference.probs_sys),
        ] {
            assert_eq!(ours.len(), theirs.len());
            let worst = ours
                .iter()
                .zip(theirs.iter())
                .map(|(a, b)| (a - b).abs())
                .fold(0.0f32, f32::max);
            assert!(worst < 1e-3, "largest difference {}", worst);
        }
    }

    #[test]
    fn counts_match_the_reference_in_any_chunking() {
        if !ready() {
            return;
        }
        let reference = reference();
        let mut model = SileroModel::load(&model_path()).unwrap();
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let sys = read_f32_wav(&fixture("vad_sys.wav"));
        let whole = count(&mut model, &mic, &sys, &[usize::MAX]);
        assert!(
            close(&whole, &reference.stats, 1.0),
            "{:?} vs {:?}",
            whole,
            reference.stats
        );
        for chunks in [&[37usize, 160, 1000][..], &[512], &[1], &[333, 4096]] {
            let chunked = count(&mut model, &mic, &sys, chunks);
            assert_eq!(chunked, whole, "chunks {:?}", chunks);
        }
    }

    #[test]
    fn one_source_only() {
        if !ready() {
            return;
        }
        let mut model = SileroModel::load(&model_path()).unwrap();
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let both = count(
            &mut model,
            &mic,
            &read_f32_wav(&fixture("vad_sys.wav")),
            &[4096],
        );

        let mut only_mic = SpeechCounter::new(true, false);
        only_mic.push(&mut model, &mic, &[]).unwrap();
        let stats = only_mic.stats(true);
        assert_eq!(stats.mic_speech_seconds, both.mic_speech_seconds);
        assert_eq!(stats.mic_only_speech_seconds, stats.mic_speech_seconds);
        assert_eq!(stats.speech_seconds, stats.mic_speech_seconds);
        assert_eq!(stats.system_speech_seconds, 0.0);

        let mut only_system = SpeechCounter::new(false, true);
        only_system.push(&mut model, &[], &mic).unwrap();
        let stats = only_system.stats(true);
        assert_eq!(stats.system_speech_seconds, both.mic_speech_seconds);
        assert_eq!(stats.mic_speech_seconds, 0.0);
        assert_eq!(stats.mic_only_speech_seconds, 0.0);
    }

    #[test]
    fn a_cached_model_starts_every_recording_fresh() {
        if !ready() {
            return;
        }
        let _cache = CACHE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let sys = read_f32_wav(&fixture("vad_sys.wav"));
        let mut fresh = SileroModel::load(&model_path()).unwrap();
        // the reference: a counter over just the last 6 s, on a fresh model
        let tail = mic.len() - 6 * SAMPLE_RATE as usize;
        let expected = count(&mut fresh, &mic[tail..], &sys[tail..], &[4096]);
        let expected_probs = probabilities(&mut fresh, &mic[tail..]);

        // a model that has just run a recording ending mid-speech, cached
        // and taken again
        let mut used = take_model(&model_path()).unwrap();
        let mut earlier = SpeechCounter::new(true, true);
        earlier.push(&mut used, &mic[..tail], &sys[..tail]).unwrap();
        return_model(&model_path(), used);
        let mut reused = take_model(&model_path()).unwrap();
        assert!(
            CACHED_MODEL.lock().unwrap().is_none(),
            "taken out while in use"
        );
        let again = count(&mut reused, &mic[tail..], &sys[tail..], &[4096]);
        assert_eq!(again, expected);
        assert_eq!(probabilities(&mut reused, &mic[tail..]), expected_probs);
        return_model(&model_path(), reused);
    }

    #[test]
    fn a_missing_model_is_an_error() {
        let err = SileroModel::load(Path::new("C:/nowhere/silero.onnx"))
            .err()
            .unwrap();
        assert!(
            err.contains("Could not load the speech detector"),
            "{}",
            err
        );
    }

    fn feed_fixture(feed: &mut SpeechFeed, mic: &[f32], sys: &[f32], piece: usize) {
        for (m, s) in mic.chunks(piece).zip(sys.chunks(piece)) {
            feed.feed(m, s);
        }
    }

    #[test]
    fn a_feed_gives_the_reference_counts() {
        if !ready() {
            return;
        }
        let _cache = CACHE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let reference = reference();
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let sys = read_f32_wav(&fixture("vad_sys.wav"));
        let mut feed = SpeechFeed::start(model_path(), true, true);
        // 10 ms at a time, as the worker writes; a little slower than real
        // time is not needed: it may run ahead of the detector
        feed_fixture(&mut feed, &mic, &sys, 160);
        let stats = feed.finish(Duration::from_secs(10)).unwrap();
        assert!(stats.complete);
        assert!(close(&stats, &reference.stats, 1.0), "{:?}", stats);
    }

    #[test]
    fn a_missing_model_gives_no_result_even_with_one_cached() {
        if !ready() {
            return;
        }
        let _cache = CACHE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        // a model from the real file is cached
        let model = take_model(&model_path()).unwrap();
        return_model(&model_path(), model);
        let mut feed = SpeechFeed::start(PathBuf::from("C:/nowhere/silero.onnx"), true, false);
        feed.feed(&[0.0; 8000], &[]);
        assert_eq!(feed.finish(Duration::from_secs(5)), None);
        // and the cached one is still there for its own file
        assert!(CACHED_MODEL.lock().unwrap().is_some());
    }

    #[test]
    fn audio_the_detector_cant_take_in_time_makes_it_incomplete() {
        if !ready() {
            return;
        }
        let mic = read_f32_wav(&fixture("vad_mic.wav"));
        let sys = read_f32_wav(&fixture("vad_sys.wav"));
        // A slow first load, and room for two batches only
        let path = model_path();
        let load: Loader = Box::new(move || {
            thread::sleep(Duration::from_millis(300));
            SileroModel::load(&path)
        });
        let mut feed = SpeechFeed::start_with(load, None, true, true, 2);
        feed_fixture(&mut feed, &mic, &sys, 160);
        let stats = feed.finish(Duration::from_secs(10)).unwrap();
        assert!(!stats.complete);
        assert!(stats.analyzed_seconds > 0.0 && stats.analyzed_seconds < 2.0);
    }

    #[test]
    fn one_huge_piece_is_split_so_at_most_30_s_waits() {
        if !ready() {
            return;
        }
        // 60 s at once while the detector is still loading: only the 30 s
        // the channel holds may wait, the rest is left out
        let path = model_path();
        let load: Loader = Box::new(move || {
            thread::sleep(Duration::from_millis(300));
            SileroModel::load(&path)
        });
        let mut feed = SpeechFeed::start_with(load, None, true, false, FEED_CAPACITY);
        let minute = vec![0.0f32; 60 * SAMPLE_RATE as usize];
        feed.feed(&minute, &[]);
        let stats = feed.finish(Duration::from_secs(20)).unwrap();
        assert!(!stats.complete);
        let held = (FEED_CAPACITY * FEED_BATCH) as f64 / SAMPLE_RATE as f64;
        assert!(
            stats.analyzed_seconds <= held && stats.analyzed_seconds > held - 1.0,
            "{} s analysed, the channel holds {} s",
            stats.analyzed_seconds,
            held
        );
    }

    #[test]
    fn pieces_of_any_size_add_up_to_whole_batches() {
        // Without a detector running, check what goes into the channel
        let (sender, audio) = mpsc::sync_channel(1000);
        let (_result_tx, result) = mpsc::channel();
        let mut feed = SpeechFeed {
            sender: Some(sender),
            result,
            batch_mic: Vec::new(),
            batch_system: Vec::new(),
            lost: false,
        };
        let mic: Vec<f32> = (0..10_000).map(|i| i as f32).collect();
        let system: Vec<f32> = (0..10_000).map(|i| -(i as f32)).collect();
        feed.feed(&mic[..3], &system[..3]);
        feed.feed(&mic[3..9_000], &system[3..9_000]);
        feed.feed(&mic[9_000..], &system[9_000..]);
        feed.send_batch();
        drop(feed);
        let batches: Vec<(Vec<f32>, Vec<f32>)> = audio.iter().collect();
        assert!(batches
            .iter()
            .all(|(m, s)| m.len() <= FEED_BATCH && m.len() == s.len()));
        assert_eq!(batches[0].0.len(), FEED_BATCH);
        let joined: Vec<f32> = batches.iter().flat_map(|(m, _)| m.clone()).collect();
        assert_eq!(joined, mic);
        let joined: Vec<f32> = batches.iter().flat_map(|(_, s)| s.clone()).collect();
        assert_eq!(joined, system);
        // one source only: the other stays empty
        let (sender, audio) = mpsc::sync_channel(1000);
        let (_result_tx, result) = mpsc::channel();
        let mut feed = SpeechFeed {
            sender: Some(sender),
            result,
            batch_mic: Vec::new(),
            batch_system: Vec::new(),
            lost: false,
        };
        feed.feed(&mic, &[]);
        feed.send_batch();
        drop(feed);
        let batches: Vec<(Vec<f32>, Vec<f32>)> = audio.iter().collect();
        assert!(batches
            .iter()
            .all(|(m, s)| m.len() <= FEED_BATCH && s.is_empty()));
        assert_eq!(batches.iter().map(|(m, _)| m.len()).sum::<usize>(), 10_000);
    }

    #[test]
    fn a_load_that_hangs_doesnt_hold_up_the_stop() {
        let load: Loader = Box::new(|| {
            thread::sleep(Duration::from_secs(5));
            Err("never".to_string())
        });
        let mut feed = SpeechFeed::start_with(load, None, true, false, FEED_CAPACITY);
        feed.feed(&[0.0; 16_000], &[]);
        let started = std::time::Instant::now();
        let stats = feed.finish(Duration::from_millis(200));
        let waited = started.elapsed();
        assert_eq!(stats, Some(SpeechStats::default()));
        assert!(!stats.unwrap().complete);
        assert!(waited < Duration::from_millis(600), "{:?}", waited);
    }

    #[test]
    fn unexpected_model_output_is_an_error_not_a_panic() {
        let state = vec![0.0; STATE_LEN];
        assert_eq!(checked_output(&[0.7], &state), Ok(0.7));
        for probability in [&[][..], &[0.1, 0.2], &[f32::NAN], &[f32::INFINITY]] {
            assert!(
                checked_output(probability, &state).is_err(),
                "{:?}",
                probability
            );
        }
        let mut bad_state = state.clone();
        bad_state[7] = f32::NAN;
        assert!(checked_output(&[0.5], &bad_state).is_err());
        assert!(checked_output(&[0.5], &state[..128]).is_err());
        assert!(checked_output(&[0.5], &[]).is_err());
    }
}
