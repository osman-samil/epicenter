//! Recording engine: one worker thread owns the cpal streams, the timeline
//! and the WAV file for a single recording.
//!
//! Stream callbacks only timestamp their buffers and hand them over a bounded
//! channel, so they never wait on the mixer or the disk. Commands and stream
//! errors use a separate channel, so a full audio channel cannot cost control
//! of the recording. Sources that fail are reopened.
//!
//! System audio is the loopback of every active output device, mixed: a call
//! app may play on headphones while Windows' default output is the speaker.
//! Devices that appear during the recording are added as soon as Windows
//! reports them, and every source outage ends up in the recording's quality
//! summary.

use crate::recorder::device_watch::DeviceWatch;
use crate::recorder::mix_core::{BlockInfo, Drained, MixInput, Timeline, TimelineStats};
use crate::recorder::vad::{self, SpeechFeed, SpeechStats};
use crate::recorder::wav_writer::WavWriter;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, FromSample, Sample, SampleFormat, SizedSample, Stream, SupportedStreamConfig};
use log::{error, info, warn};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Audio is written this far behind real time, so blocks that arrive a
/// little late still land in the mix instead of being dropped
const WRITE_DELAY_SECONDS: f64 = 0.5;

/// After stop, how long at most to wait for blocks captured before the stop
/// moment
const STOP_GRACE: Duration = Duration::from_millis(250);

/// After stop, every running stream gets at least this long to deliver what
/// it captured before it: a source that was idle (loopback while nothing
/// played) or hasn't called back yet may still have a block in the device.
/// A few device periods (10 ms) and the capture lag seen (up to 27 ms).
const MIN_STOP_GRACE: Duration = Duration::from_millis(60);

/// How long a stop waits for the speech detector's result; past that the
/// result counts as incomplete
const SPEECH_WAIT: Duration = Duration::from_secs(3);

/// How long the microphone has to send its first audio once its stream is
/// started; WASAPI starts it on the stream's own thread, so an open stream
/// isn't yet a working one
const MIC_START_TIMEOUT: Duration = Duration::from_secs(2);

/// An output's loopback stream that reported no error for this long counts
/// as started (idle loopback sends nothing, so no audio is waited for)
const OUTPUT_START_CONFIRM: Duration = Duration::from_millis(500);

/// Buffers waiting for the worker; about 2.5 s of 10 ms blocks per source
const AUDIO_CHANNEL_BLOCKS: usize = 512;

/// Backup for device notices that never came
const DEVICE_POLL: Duration = Duration::from_secs(1);
const REOPEN_INTERVAL: Duration = Duration::from_secs(2);
const DROPPED_REPORT_INTERVAL: Duration = Duration::from_secs(10);

/// A capture timestamp further behind its callback than this is broken
/// (some drivers report 0); the block is then timed by its callback
const MAX_CAPTURE_LAG_SECONDS: f64 = 0.5;

/// Something the user should know about the recording in progress.
#[derive(Debug, Clone)]
pub struct Warning {
    pub message: String,
    /// No more audio can be saved: capture has stopped and the recording
    /// should be stopped so what was saved is kept
    pub fatal: bool,
}

impl Warning {
    fn notice(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            fatal: false,
        }
    }
}

/// Called on the worker thread with a warning for the user.
pub type WarningSink = Box<dyn Fn(Warning) + Send + 'static>;

/// What one recording captures.
pub struct CaptureSpec {
    /// Microphone by device name ("default" for the system default)
    pub microphone: Option<String>,
    /// Also capture what every active output device plays (WASAPI loopback)
    pub system_audio: bool,
    /// The recording is written as mono at this rate
    pub output_rate: u32,
    /// The speech detector's model (Silero VAD v5); None, or a rate the
    /// detector doesn't work at, runs no detector
    pub speech_model: Option<PathBuf>,
}

/// A stretch of the recording in which one source captured nothing because
/// it had failed.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Outage {
    /// "microphone" or "output"
    pub source: &'static str,
    pub device: String,
    pub from_secs: f64,
    pub to_secs: f64,
}

/// An output device that went away during the recording. Not an outage:
/// what played on it may have moved to another output, which is recorded.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLeft {
    pub device: String,
    pub at_secs: f64,
}

/// What went wrong while recording, kept with the recording.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordingQuality {
    pub outages: Vec<Outage>,
    pub devices_left: Vec<DeviceLeft>,
    /// Audio lost because the worker fell behind the devices
    pub dropped_ms: u64,
    /// Audio that arrived after its place in the file was written
    pub late_ms: u64,
    /// Audio dropped because a device delivered more than the elapsed time
    pub overlap_ms: u64,
    /// The first failed write; nothing after it was saved
    pub write_error: Option<String>,
    /// The file could not be closed properly; it may still be readable
    pub finalize_error: Option<String>,
}

impl RecordingQuality {
    /// True when the file may be missing audio or be damaged.
    pub fn is_damaged(&self) -> bool {
        self.write_error.is_some() || self.finalize_error.is_some()
    }
}

/// Result of a stopped recording.
#[derive(Debug)]
pub struct Finished {
    pub sample_rate: u32,
    pub duration_seconds: f32,
    pub quality: RecordingQuality,
    /// Speech found in what was saved; None when no detector ran
    pub speech: Option<SpeechStats>,
}

/// Handle to the worker of one recording session.
pub struct Engine {
    control: Sender<Control>,
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
}

impl Engine {
    /// Opens the devices and starts the streams. Returns once they run, or
    /// with the reason they could not be started. `writer` must be mono at
    /// `spec.output_rate`; the caller creates it, so it knows whose file it is.
    pub fn start(
        spec: CaptureSpec,
        writer: WavWriter,
        on_warning: WarningSink,
    ) -> Result<Self, String> {
        let shared = Arc::new(Shared::default());
        let (control_tx, control_rx) = mpsc::channel();
        let (audio_tx, audio_rx) = mpsc::sync_channel(AUDIO_CHANNEL_BLOCKS);
        let (ready_tx, ready_rx) = mpsc::channel();

        let worker_shared = shared.clone();
        let worker_control = control_tx.clone();
        let worker = thread::spawn(move || {
            let callbacks = CallbackContext {
                shared: worker_shared.clone(),
                audio: audio_tx,
                control: worker_control,
            };
            let mut worker = match Worker::open(spec, writer, worker_shared, callbacks, on_warning)
            {
                Ok(worker) => worker,
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            // Only a microphone that really delivers makes a started recording
            let started = worker
                .await_microphone(&control_rx, &audio_rx)
                .and_then(|()| worker.check_outputs_at_start(&control_rx, &audio_rx));
            if let Err(e) = started {
                let _ = ready_tx.send(Err(e));
                return;
            }
            let _ = ready_tx.send(Ok(()));
            worker.run(control_rx, audio_rx);
        });

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                control: control_tx,
                shared,
                worker: Some(worker),
            }),
            Ok(Err(e)) => {
                let _ = worker.join();
                Err(e)
            }
            Err(_) => {
                let _ = worker.join();
                Err("Recording worker stopped while starting".to_string())
            }
        }
    }

    /// Starts recording now. Audio captured before this moment is left out.
    pub fn begin(&self) {
        if self.shared.start.set(Instant::now()).is_err() {
            warn!("Recording already started for this session");
        }
        self.shared.accepting.store(true, Ordering::Release);
    }

    pub fn is_recording(&self) -> bool {
        self.shared.accepting.load(Ordering::Acquire)
    }

    /// Stops recording, writes the remaining audio and closes the file.
    pub fn stop(&self) -> Result<Finished, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.control
            .send(Control::Stop {
                at: Instant::now(),
                reply: reply_tx,
            })
            .map_err(|_| "Recording worker is not running".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "Recording worker stopped before finishing".to_string())?
    }

    /// Discards the recording and closes the file so it can be deleted.
    pub fn cancel(&self) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.control
            .send(Control::Cancel { reply: reply_tx })
            .map_err(|_| "Recording worker is not running".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "Recording worker stopped before cancelling".to_string())
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.control.send(Control::Shutdown);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

enum Control {
    Stop {
        at: Instant,
        reply: Sender<Result<Finished, String>>,
    },
    Cancel {
        reply: Sender<()>,
    },
    StreamError {
        input: MixInput,
        generation: u32,
        message: String,
    },
    /// A stream reported a capture timestamp that cannot be right
    InvalidTimestamp {
        input: MixInput,
        generation: u32,
        lag_secs: f64,
    },
    /// Windows added, removed or switched an audio device
    DevicesChanged,
    Shutdown,
}

struct AudioBlock {
    info: BlockInfo,
    samples: Vec<f32>,
}

/// State the stream callbacks share with the worker and the handle.
#[derive(Default)]
struct Shared {
    /// When the recording started; unset until `Engine::begin`
    start: OnceLock<Instant>,
    /// Callbacks forward audio only while this is set
    accepting: AtomicBool,
    /// Blocks lost because the audio channel was full
    dropped_blocks: AtomicU64,
    /// Blocks sent but not yet taken by the worker
    queued: AtomicUsize,
    /// Spent sample buffers, reused by the callbacks
    pool: Mutex<Vec<Vec<f32>>>,
    /// A device notice is waiting for the worker; later ones until then
    /// are folded into it
    devices_changed: AtomicBool,
    /// Generation of the microphone stream that last called back, also
    /// before the recording begins: shows the stream really started
    mic_seen: AtomicU32,
}

/// Everything a stream callback needs; cloned into each stream.
#[derive(Clone)]
struct CallbackContext {
    shared: Arc<Shared>,
    audio: SyncSender<AudioBlock>,
    control: Sender<Control>,
}

impl CallbackContext {
    /// Forwards one callback buffer. Returns the capture lag if it was
    /// invalid and ignored, so the caller can report it once.
    fn push<T>(
        &self,
        input: MixInput,
        generation: u32,
        config: (u32, u16),
        data: &[T],
        callback_info: &cpal::InputCallbackInfo,
    ) -> Option<f64>
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        let now = Instant::now();
        if input == MixInput::Microphone {
            self.shared.mic_seen.store(generation, Ordering::Release);
        }
        if !self.shared.accepting.load(Ordering::Acquire) {
            return None;
        }
        let &start = self.shared.start.get()?;

        // Signed, so audio captured before the start keeps a negative time
        // and the timeline can leave it out
        let since_start = if now >= start {
            (now - start).as_secs_f64()
        } else {
            -(start - now).as_secs_f64()
        };
        let timestamp = callback_info.timestamp();
        // Capture can be reported slightly after the callback, and the very
        // first callback may carry no time at all: the block is then timed
        // by its callback
        let lag = timestamp
            .callback
            .duration_since(&timestamp.capture)
            .map(|lag| lag.as_secs_f64());
        let invalid_lag = lag.filter(|&lag| lag > MAX_CAPTURE_LAG_SECONDS);
        let block_secs = data.len() as f64 / (config.1.max(1) as f64 * config.0.max(1) as f64);
        let (start_secs, timed_by_capture) = block_start(
            since_start,
            lag.filter(|&lag| lag <= MAX_CAPTURE_LAG_SECONDS),
            block_secs,
        );

        let mut samples = self
            .shared
            .pool
            .try_lock()
            .ok()
            .and_then(|mut pool| pool.pop())
            .unwrap_or_default();
        samples.clear();
        samples.extend(data.iter().map(|&sample| f32::from_sample(sample)));

        let block = AudioBlock {
            info: BlockInfo {
                input,
                generation,
                start_secs,
                timed_by_capture,
                sample_rate: config.0,
                channels: config.1,
            },
            samples,
        };
        // Count first, so the worker never sees a block it was not told about
        self.shared.queued.fetch_add(1, Ordering::AcqRel);
        if self.audio.try_send(block).is_err() {
            self.shared.queued.fetch_sub(1, Ordering::AcqRel);
            self.shared.dropped_blocks.fetch_add(1, Ordering::Relaxed);
        }
        invalid_lag
    }
}

/// When a block's first frame was captured, in seconds from the recording
/// start, and whether that comes from the device's capture time. `lag` is how
/// long before the callback the capture was, when the stream tells it (and it
/// is believable). Otherwise the callback is taken to come once the block is
/// full, so the block began its own length before: timed at the callback
/// itself, the last block before a stop would land after it and be cut.
fn block_start(since_start: f64, lag: Option<f64>, block_secs: f64) -> (f64, bool) {
    match lag {
        Some(lag) => (since_start - lag, true),
        None => (since_start - block_secs, false),
    }
}

/// Whether a stop still waits for blocks captured before it: any running
/// stream gets `MIN_STOP_GRACE`, and a running source whose newest block ends
/// short of the stop is waited for, all within `STOP_GRACE` of the stop.
fn keep_waiting_at_stop(
    since_stop: Duration,
    any_stream_running: bool,
    latest_ends: impl IntoIterator<Item = f64>,
    stop_secs: f64,
) -> bool {
    if since_stop >= STOP_GRACE {
        return false;
    }
    if any_stream_running && since_stop < MIN_STOP_GRACE {
        return true;
    }
    latest_ends
        .into_iter()
        .any(|end| end.is_finite() && end < stop_secs && end > stop_secs - WRITE_DELAY_SECONDS)
}

/// Why a stream didn't start
#[derive(Debug, PartialEq)]
enum StartFailure {
    /// It reported this error
    Error(String),
    /// It sent nothing in time
    Silent,
}

/// Waits up to `timeout` for a started stream to deliver (`delivered`),
/// taking messages meanwhile (`next_message` waits up to the given time for
/// one): its own failure (`failure_of`) ends the wait, others go to
/// `handle_other`. A failure queued by the time it delivered still counts.
fn await_start(
    timeout: Duration,
    mut delivered: impl FnMut() -> bool,
    mut next_message: impl FnMut(Duration) -> Option<Control>,
    mut failure_of: impl FnMut(&Control) -> Option<String>,
    mut handle_other: impl FnMut(Control),
) -> Result<(), StartFailure> {
    let deadline = Instant::now() + timeout;
    loop {
        let ready = delivered();
        while let Some(message) = next_message(Duration::ZERO) {
            if let Some(reason) = failure_of(&message) {
                return Err(StartFailure::Error(reason));
            }
            handle_other(message);
        }
        if ready {
            return Ok(());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(StartFailure::Silent);
        }
        if let Some(message) = next_message(left.min(Duration::from_millis(5))) {
            if let Some(reason) = failure_of(&message) {
                return Err(StartFailure::Error(reason));
            }
            handle_other(message);
        }
    }
}

/// A stretch of time as the user reads it: seconds, minutes, or hours and
/// minutes.
fn span_text(secs: f64) -> String {
    let seconds = secs.round() as u64;
    let minutes = (secs / 60.0).round() as u64;
    if seconds < 60 {
        format!("{} sn", seconds)
    } else if minutes < 60 {
        format!("{} dk", minutes)
    } else {
        format!("{} sa {} dk", minutes / 60, minutes % 60)
    }
}

/// Whether a recording may start once the outputs' first failures are in:
/// with a microphone it may, and system audio alone needs an output still
/// running (else the reasons the outputs gave say why not).
fn start_with_outputs(
    has_microphone: bool,
    running_outputs: usize,
    reasons: &[String],
) -> Result<(), String> {
    if has_microphone || running_outputs > 0 {
        return Ok(());
    }
    Err(if reasons.is_empty() {
        "No output device to record system audio from".to_string()
    } else {
        format!("Could not record any output: {}", reasons.join("; "))
    })
}

/// Takes every message already queued, without waiting, and hands each to
/// `handle`. Returns the output streams' failures among them.
fn take_queued_failures(
    control: &Receiver<Control>,
    mut handle: impl FnMut(Control),
) -> Vec<(MixInput, String)> {
    let mut failures = Vec::new();
    while let Ok(message) = control.try_recv() {
        if let Control::StreamError {
            input: input @ MixInput::Output(_),
            message: reason,
            ..
        } = &message
        {
            failures.push((*input, reason.clone()));
        }
        handle(message);
    }
    failures
}

/// What a starting stream has come to: started (`Some(true)`), failed to
/// deliver in time (`Some(false)`, the microphone only) or not yet decided.
fn starting_outcome(is_microphone: bool, elapsed: Duration, delivered: bool) -> Option<bool> {
    if delivered {
        return Some(true);
    }
    if is_microphone {
        return (elapsed >= MIC_START_TIMEOUT).then_some(false);
    }
    (elapsed >= OUTPUT_START_CONFIRM).then_some(true)
}

/// Where a source stands.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SourceState {
    /// Its stream was opened and asked to start at `since`; WASAPI starts it
    /// on the stream's own thread and reports a failure only then
    Starting { since: Instant },
    /// Its stream has delivered audio (or, for an output, reported no error
    /// for `OUTPUT_START_CONFIRM`)
    Active,
    /// Its device is there but the stream failed or would not open; it is
    /// reopened every `REOPEN_INTERVAL`
    Failed,
    /// Its output device is gone; it comes back if the device does
    Gone,
}

/// One capture source and the stream currently feeding it.
struct SourceSlot {
    input: MixInput,
    /// The device's own name, also while the spec says "default"
    label: String,
    /// The output device, compared by endpoint ID; None for the microphone
    device: Option<Device>,
    generation: u32,
    stream: Option<Stream>,
    state: SourceState,
    last_attempt: Instant,
    /// While a failure lasts: the recording time it began and the device
    /// that failed ("default" may come back as another one)
    outage_from: Option<(f64, String)>,
}

impl SourceSlot {
    /// Has a stream that is starting or delivering
    fn is_running(&self) -> bool {
        matches!(
            self.state,
            SourceState::Active | SourceState::Starting { .. }
        ) && self.stream.is_some()
    }

    fn kind(&self) -> &'static str {
        match self.input {
            MixInput::Microphone => "microphone",
            MixInput::Output(_) => "output",
        }
    }
}

/// The speech detector for a recording, if it has a model and is written at
/// the rate the detector works at (it is never given audio at another rate)
fn speech_feed(spec: &CaptureSpec) -> Option<SpeechFeed> {
    let model = spec.speech_model.clone()?;
    if spec.output_rate != vad::SAMPLE_RATE {
        info!(
            "Speech detector not run: recording at {} Hz, it works at {} Hz",
            spec.output_rate,
            vad::SAMPLE_RATE
        );
        return None;
    }
    Some(SpeechFeed::start(
        model,
        spec.microphone.is_some(),
        spec.system_audio,
    ))
}

struct Worker {
    spec: CaptureSpec,
    host: cpal::Host,
    timeline: Timeline,
    writer: Option<WavWriter>,
    shared: Arc<Shared>,
    callbacks: CallbackContext,
    on_warning: WarningSink,
    sources: Vec<SourceSlot>,
    /// Kept registered for the whole recording; None without system audio
    /// or if Windows refused (polling still covers it)
    _device_watch: Option<DeviceWatch>,
    next_output: u16,
    quality: RecordingQuality,
    /// Capture stopped for good after a failed write
    capture_failed: bool,
    /// The user was told that no output device is left to record
    warned_no_outputs: bool,
    reported_dropped: u64,
    last_dropped_report: Option<Instant>,
    last_device_poll: Instant,
    /// Capture time (from recording start) of the newest block per source
    latest_block_end: HashMap<MixInput, f64>,
    /// Measures speech in what is saved, on its own thread
    speech: Option<SpeechFeed>,
}

impl Worker {
    fn open(
        spec: CaptureSpec,
        writer: WavWriter,
        shared: Arc<Shared>,
        callbacks: CallbackContext,
        on_warning: WarningSink,
    ) -> Result<Self, String> {
        if spec.microphone.is_none() && !spec.system_audio {
            return Err("Nothing to record: no microphone and no system audio".to_string());
        }

        // Watch before the first scan, so a device that changes in between
        // is not missed
        let device_watch = if spec.system_audio {
            let notices = Mutex::new(callbacks.control.clone());
            let flag = shared.clone();
            match DeviceWatch::start(move || {
                if !flag.devices_changed.swap(true, Ordering::AcqRel) {
                    if let Ok(control) = notices.lock() {
                        let _ = control.send(Control::DevicesChanged);
                    }
                }
            }) {
                Ok(watch) => Some(watch),
                Err(e) => {
                    warn!("{}; relying on polling", e);
                    None
                }
            }
        } else {
            None
        };

        let host = cpal::default_host();
        let mut worker = Self {
            timeline: Timeline::new(spec.output_rate),
            spec,
            host,
            writer: Some(writer),
            shared,
            callbacks,
            on_warning,
            sources: Vec::new(),
            _device_watch: device_watch,
            next_output: 0,
            quality: RecordingQuality::default(),
            capture_failed: false,
            warned_no_outputs: false,
            reported_dropped: 0,
            last_dropped_report: None,
            last_device_poll: Instant::now(),
            latest_block_end: HashMap::new(),
            speech: None,
        };

        if let Some(name) = worker.spec.microphone.clone() {
            worker.sources.push(SourceSlot {
                input: MixInput::Microphone,
                label: name,
                device: None,
                generation: 0,
                stream: None,
                state: SourceState::Failed,
                last_attempt: Instant::now(),
                outage_from: None,
            });
            // Without its microphone the recording can't start; that it
            // really delivers is waited for once the worker runs
            worker.open_source(0)?;
            worker.sources[0].state = SourceState::Starting {
                since: Instant::now(),
            };
        }

        if worker.spec.system_audio {
            let devices: Vec<Device> = match worker.host.output_devices() {
                Ok(devices) => devices.collect(),
                // With a working microphone the recording goes on; polling
                // picks the outputs up once they can be listed
                Err(e) if worker.spec.microphone.is_some() => {
                    warn!("Could not list output devices: {}", e);
                    worker.warn_no_outputs(
                        "Ses çıkış cihazları okunamadı; bilgisayar sesi şimdilik kaydedilmiyor.",
                    );
                    Vec::new()
                }
                Err(e) => return Err(format!("Failed to list output devices: {}", e)),
            };
            let mut reasons = Vec::new();
            for device in devices {
                let index = worker.add_output(device);
                if let Err(e) = worker.open_source(index) {
                    reasons.push(format!("{}: {}", worker.sources[index].label, e));
                    worker.mark_failed(index, &e);
                } else {
                    worker.sources[index].state = SourceState::Starting {
                        since: Instant::now(),
                    };
                }
            }
            start_with_outputs(
                worker.spec.microphone.is_some(),
                worker.running_outputs(),
                &reasons,
            )?;
            let any_output = worker.running_outputs() > 0;
            if !any_output && reasons.is_empty() {
                worker
                    .warn_no_outputs("Ses çıkış cihazı bulunamadı; bilgisayar sesi kaydedilmiyor.");
            }
        }
        worker.speech = speech_feed(&worker.spec);
        Ok(worker)
    }

    /// Waits until the microphone's stream delivers, or says why it didn't.
    /// Other messages meanwhile are handled as usual.
    fn await_microphone(
        &mut self,
        control: &Receiver<Control>,
        audio: &Receiver<AudioBlock>,
    ) -> Result<(), String> {
        let Some(index) = self
            .sources
            .iter()
            .position(|source| source.input == MixInput::Microphone)
        else {
            return Ok(());
        };
        let generation = self.sources[index].generation;
        let label = self.sources[index].label.clone();
        let shared = self.shared.clone();
        await_start(
            MIC_START_TIMEOUT,
            || shared.mic_seen.load(Ordering::Acquire) == generation,
            |wait| {
                if wait.is_zero() {
                    control.try_recv().ok()
                } else {
                    control.recv_timeout(wait).ok()
                }
            },
            |message| match message {
                Control::StreamError {
                    input: MixInput::Microphone,
                    generation: failed,
                    message,
                } if *failed == generation => Some(message.clone()),
                _ => None,
            },
            |message| {
                self.handle_control(message, audio);
            },
        )
        .map_err(|failure| match failure {
            StartFailure::Error(reason) => {
                format!("Microphone '{}' did not start: {}", label, reason)
            }
            StartFailure::Silent => format!(
                "Microphone '{}' sent no audio within {} s",
                label,
                MIC_START_TIMEOUT.as_secs()
            ),
        })?;
        self.sources[index].state = SourceState::Active;
        Ok(())
    }

    /// Takes the failures the streams have already reported, without
    /// waiting (idle loopback sends nothing to wait for). Recording system
    /// audio alone, an output must still be running.
    fn check_outputs_at_start(
        &mut self,
        control: &Receiver<Control>,
        audio: &Receiver<AudioBlock>,
    ) -> Result<(), String> {
        let failures = take_queued_failures(control, |message| {
            self.handle_control(message, audio);
        });
        let reasons: Vec<String> = failures
            .iter()
            .map(|(input, reason)| {
                let label = self
                    .sources
                    .iter()
                    .find(|source| source.input == *input)
                    .map_or("output", |source| source.label.as_str());
                format!("{}: {}", label, reason)
            })
            .collect();
        start_with_outputs(
            self.spec.microphone.is_some(),
            self.running_outputs(),
            &reasons,
        )
    }

    fn run(&mut self, control: Receiver<Control>, audio: Receiver<AudioBlock>) {
        loop {
            // Commands and stream errors first, so a busy audio channel
            // never delays stop or cancel
            loop {
                match control.try_recv() {
                    Ok(message) => {
                        if !self.handle_control(message, &audio) {
                            return;
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        self.close_file_at_now(&audio);
                        return;
                    }
                }
            }

            match audio.recv_timeout(Duration::from_millis(20)) {
                Ok(block) => {
                    self.push(block);
                    for block in audio.try_iter().take(64) {
                        self.push(block);
                    }
                }
                Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {}
            }

            self.tick();
        }
    }

    /// Returns false when the worker should exit.
    fn handle_control(&mut self, message: Control, audio: &Receiver<AudioBlock>) -> bool {
        match message {
            Control::Stop { at, reply } => {
                let _ = reply.send(self.finish(at, audio));
                true
            }
            Control::Cancel { reply } => {
                self.shared.accepting.store(false, Ordering::Release);
                self.speech = None;
                self.sources
                    .iter_mut()
                    .for_each(|source| source.stream = None);
                // Dropping the writer closes the file so it can be deleted
                if let Some(mut writer) = self.writer.take() {
                    let _ = writer.finalize();
                }
                let _ = reply.send(());
                true
            }
            Control::StreamError {
                input,
                generation,
                message,
            } => {
                self.stream_failed(input, generation, &message);
                true
            }
            Control::InvalidTimestamp {
                input,
                generation,
                lag_secs,
            } => {
                warn!(
                    "{:?} stream (generation {}) reports capture times {:.1} s behind its \
                     callbacks; timing its audio by callback time instead",
                    input, generation, lag_secs
                );
                true
            }
            Control::DevicesChanged => {
                self.shared.devices_changed.store(false, Ordering::Release);
                self.refresh_outputs();
                true
            }
            Control::Shutdown => {
                self.close_file_at_now(audio);
                false
            }
        }
    }

    /// Takes one block received from the audio channel.
    fn push(&mut self, block: AudioBlock) {
        self.shared.queued.fetch_sub(1, Ordering::AcqRel);
        let info = block.info;
        let end = info.start_secs
            + block.samples.len() as f64 / (info.channels.max(1) as f64 * info.sample_rate as f64);
        let latest = self
            .latest_block_end
            .entry(info.input)
            .or_insert(f64::NEG_INFINITY);
        *latest = latest.max(end);
        // Audio from a starting stream shows it works
        if let Some(index) = self.sources.iter().position(|source| {
            source.input == info.input
                && source.generation == info.generation
                && matches!(source.state, SourceState::Starting { .. })
        }) {
            self.source_started(index);
        }

        match self.timeline.push(info, &block.samples) {
            // The recorder stood still before this block: what came before
            // goes out now, so nothing piles up across such stops
            Ok(Some(earlier)) => {
                self.write_drained(earlier);
                self.report_skipped();
            }
            Ok(None) => {}
            Err(e) => error!("Failed to mix {:?} audio: {}", info.input, e),
        }
        if let Ok(mut pool) = self.shared.pool.lock() {
            if pool.len() < AUDIO_CHANNEL_BLOCKS {
                pool.push(block.samples);
            }
        }
    }

    /// Writes mixed audio that no late block can still change, and runs
    /// the periodic device checks.
    fn tick(&mut self) {
        // Nothing left to do once the file is closed or can't be written
        if self.writer.is_none() || self.capture_failed {
            return;
        }
        // While blocks still wait in the channel, their time may lie before
        // the write limit; writing now would turn them into silence
        let caught_up = self.shared.queued.load(Ordering::Acquire) == 0;
        if let (Some(start), true) = (self.shared.start.get(), caught_up) {
            if self.shared.accepting.load(Ordering::Acquire) {
                let until = start.elapsed().as_secs_f64() - WRITE_DELAY_SECONDS;
                match self.timeline.drain_sources_until(until) {
                    Ok(drained) => {
                        self.write_drained(drained);
                        self.report_skipped();
                    }
                    Err(e) => error!("Failed to mix audio: {}", e),
                }
            }
        }

        self.report_dropped_blocks();
        self.check_starting_sources();

        if self.spec.system_audio && self.last_device_poll.elapsed() >= DEVICE_POLL {
            self.refresh_outputs();
        }

        for index in 0..self.sources.len() {
            let source = &self.sources[index];
            if source.state == SourceState::Failed
                && source.last_attempt.elapsed() >= REOPEN_INTERVAL
            {
                self.reopen(index);
            }
        }
    }

    fn finish(&mut self, at: Instant, audio: &Receiver<AudioBlock>) -> Result<Finished, String> {
        let Some(&start) = self.shared.start.get() else {
            return Err("Recording was never started".to_string());
        };
        let stop_secs = at.saturating_duration_since(start).as_secs_f64();
        // Whatever still arrives, the file ends at the stop
        self.timeline.end_at(stop_secs);

        // Wait briefly for blocks captured before the stop moment, timed
        // from the stop itself (not from when this worker got to it)
        while !self.capture_failed {
            let running: Vec<MixInput> = self
                .sources
                .iter()
                .filter(|source| source.is_running())
                .map(|source| source.input)
                .collect();
            let latest_ends = running
                .iter()
                .filter_map(|input| self.latest_block_end.get(input).copied());
            if !keep_waiting_at_stop(at.elapsed(), !running.is_empty(), latest_ends, stop_secs) {
                break;
            }
            if let Ok(block) = audio.recv_timeout(Duration::from_millis(5)) {
                self.push(block);
            }
        }
        self.stop_streams_and_drain(audio);

        let drained = self.timeline.finish_sources(stop_secs)?;
        self.write_drained(drained);
        self.report_skipped();
        let stats = self.timeline.stats();
        if stats != TimelineStats::default() {
            info!("Recording timeline: {:?}", stats);
        }
        let rate = self.spec.output_rate.max(1) as u64;
        // Filled gaps are normal (idle loopback sends nothing); audio that
        // arrived after its place was written is lost, so say so
        if stats.late_samples > 0 {
            let lost_ms = (stats.late_samples * 1000 / rate).max(1);
            (self.on_warning)(Warning::notice(format!(
                "Kayıtta yaklaşık {} ms ses geç ulaştığı için kaydedilemedi.",
                lost_ms
            )));
        }

        self.close_outages(stop_secs);
        self.quality.late_ms = stats.late_samples * 1000 / rate;
        self.quality.overlap_ms = stats.overlap_frames * 1000 / rate;
        self.quality.dropped_ms = self.shared.dropped_blocks.load(Ordering::Relaxed) * 10;

        let mut writer = self
            .writer
            .take()
            .ok_or_else(|| "Recording file is already closed".to_string())?;
        // A file that can't be closed properly still holds the audio; keep
        // it and say what went wrong instead of losing the recording
        if let Err(e) = writer.finalize() {
            let message = format!("Kayıt dosyası düzgün kapatılamadı: {}", e);
            error!("{}", message);
            self.quality.finalize_error = Some(message);
        }
        let (sample_rate, _, duration_seconds) = writer.get_metadata();
        if let Some(e) = &self.quality.write_error {
            warn!("Recording finished after a write error: {}", e);
        }
        let speech = self.speech.take().and_then(|feed| feed.finish(SPEECH_WAIT));
        Ok(Finished {
            sample_rate,
            duration_seconds,
            quality: self.quality.clone(),
            speech,
        })
    }

    /// Closes the streams, then takes every block they sent. Closing waits
    /// for running callbacks, so nothing they captured is left behind. It
    /// also releases the devices (and the microphone-in-use indicator).
    fn stop_streams_and_drain(&mut self, audio: &Receiver<AudioBlock>) {
        self.sources
            .iter_mut()
            .for_each(|source| source.stream = None);
        self.shared.accepting.store(false, Ordering::Release);
        for block in audio.try_iter() {
            self.push(block);
        }
    }

    /// Keeps whatever was recorded when the session closes without a stop.
    fn close_file_at_now(&mut self, audio: &Receiver<AudioBlock>) {
        // Nobody reads its result
        self.speech = None;
        let stop_secs = self
            .shared
            .start
            .get()
            .map(|start| start.elapsed().as_secs_f64());
        if let Some(stop_secs) = stop_secs {
            self.timeline.end_at(stop_secs);
        }
        self.stop_streams_and_drain(audio);
        if self.writer.is_none() {
            return;
        }
        if let Some(stop_secs) = stop_secs {
            match self.timeline.finish(stop_secs) {
                Ok(samples) => self.write(&samples),
                Err(e) => error!("Failed to mix final audio: {}", e),
            }
        }
        if let Some(mut writer) = self.writer.take() {
            let _ = writer.finalize();
        }
    }

    /// Tells the user about time left out because the recorder stood still
    /// (see `mix_core::MAX_SPAN_SECONDS`), and keeps it in the quality
    /// summary as an outage of every source that was recording. Judged by
    /// state, not by an open stream: at the stop the streams are closed first.
    fn report_skipped(&mut self) {
        for (from_secs, to_secs) in self.timeline.take_skipped() {
            warn!(
                "Recorder stood still from {:.1} s to {:.1} s; that time is left out",
                from_secs, to_secs
            );
            let recording = self.sources.iter().filter(|source| {
                matches!(
                    source.state,
                    SourceState::Active | SourceState::Starting { .. }
                )
            });
            for source in recording {
                self.quality.outages.push(Outage {
                    source: source.kind(),
                    device: source.label.clone(),
                    from_secs,
                    to_secs,
                });
            }
            (self.on_warning)(Warning::notice(format!(
                "Kayıt {} boyunca ses almadı (bilgisayar uykuda kalmış olabilir); bu süre kayda eklenmedi.",
                span_text(to_secs - from_secs)
            )));
        }
    }

    /// Writes the mix; what was saved also goes to the speech detector.
    fn write_drained(&mut self, drained: Drained) {
        self.write(&drained.mix);
        if self.quality.write_error.is_none() {
            if let Some(feed) = self.speech.as_mut() {
                feed.feed(&drained.microphone, &drained.system);
            }
        }
    }

    fn write(&mut self, samples: &[f32]) {
        if samples.is_empty() || self.quality.write_error.is_some() {
            return;
        }
        let Some(writer) = self.writer.as_mut() else {
            return;
        };
        if let Err(e) = writer.write_samples_f32(samples) {
            let message = format!("Kayıt diske yazılamıyor: {}", e);
            error!("{}", message);
            self.quality.write_error = Some(message.clone());
            self.fail_capture(message);
        }
    }

    /// Nothing more can be saved (disk full, file size limit): stop
    /// capturing, so the app doesn't keep showing a recording that saves
    /// nothing, and tell the frontend to stop the recording.
    fn fail_capture(&mut self, message: String) {
        self.capture_failed = true;
        self.shared.accepting.store(false, Ordering::Release);
        let now = self.now_secs();
        for index in 0..self.sources.len() {
            self.sources[index].stream = None;
            self.end_outage(index, now);
        }
        (self.on_warning)(Warning {
            message: format!(
                "{} Kayıt durduruldu; o ana kadar kaydedilen ses saklanıyor.",
                message
            ),
            fatal: true,
        });
    }

    fn report_dropped_blocks(&mut self) {
        let dropped = self.shared.dropped_blocks.load(Ordering::Relaxed);
        if dropped == self.reported_dropped {
            return;
        }
        let due = self
            .last_dropped_report
            .map_or(true, |at| at.elapsed() >= DROPPED_REPORT_INTERVAL);
        if due {
            let lost = dropped - self.reported_dropped;
            (self.on_warning)(Warning::notice(format!(
                "Bilgisayar yetişemediği için kayıttan yaklaşık {} ms ses atlandı.",
                lost * 10
            )));
            self.reported_dropped = dropped;
            self.last_dropped_report = Some(Instant::now());
        }
    }

    /// Seconds since the recording started, or 0 before it has.
    fn now_secs(&self) -> f64 {
        self.shared
            .start
            .get()
            .map_or(0.0, |start| start.elapsed().as_secs_f64())
    }

    /// Outputs whose stream is known to work
    fn active_outputs(&self) -> usize {
        self.sources
            .iter()
            .filter(|s| matches!(s.input, MixInput::Output(_)) && s.state == SourceState::Active)
            .count()
    }

    /// Outputs whose stream works or is starting
    fn running_outputs(&self) -> usize {
        self.sources
            .iter()
            .filter(|s| matches!(s.input, MixInput::Output(_)) && s.is_running())
            .count()
    }

    /// Settles starting streams: the microphone once it delivers (failed if
    /// it doesn't in time), an output once it has reported no error for a
    /// while.
    fn check_starting_sources(&mut self) {
        for index in 0..self.sources.len() {
            let source = &self.sources[index];
            let SourceState::Starting { since } = source.state else {
                continue;
            };
            let is_microphone = source.input == MixInput::Microphone;
            let delivered =
                is_microphone && self.shared.mic_seen.load(Ordering::Acquire) == source.generation;
            match starting_outcome(is_microphone, since.elapsed(), delivered) {
                Some(true) => self.source_started(index),
                Some(false) => self.mark_failed(index, "no audio came from it"),
                None => {}
            }
        }
    }

    fn add_output(&mut self, device: Device) -> usize {
        let label = device.name().unwrap_or_else(|_| "çıkış cihazı".to_string());
        let input = MixInput::Output(self.next_output);
        self.next_output = self.next_output.wrapping_add(1);
        self.sources.push(SourceSlot {
            input,
            label,
            device: Some(device),
            generation: 0,
            stream: None,
            state: SourceState::Failed,
            last_attempt: Instant::now(),
            outage_from: None,
        });
        self.sources.len() - 1
    }

    /// A source that should record and can't: start its outage and tell the
    /// user once; it is retried from `tick`.
    fn mark_failed(&mut self, index: usize, reason: &str) {
        let now = self.now_secs();
        let source = &mut self.sources[index];
        source.stream = None;
        source.last_attempt = Instant::now();
        // A retry that fails too is part of the same outage
        let already_failing = source.outage_from.is_some();
        source.state = SourceState::Failed;
        if already_failing || self.capture_failed {
            return;
        }
        source.outage_from = Some((now, source.label.clone()));
        let warning = match source.input {
            MixInput::Microphone => format!(
                "Mikrofon bağlantısı kesildi ({}: {}). Yeniden bağlanmaya çalışılıyor.",
                source.label, reason
            ),
            MixInput::Output(_) => format!(
                "Bilgisayar sesi {} üzerinden kaydedilemiyor ({}). Yeniden deneniyor.",
                source.label, reason
            ),
        };
        (self.on_warning)(Warning::notice(warning));
    }

    /// Records the end of a source's outage, if it had one.
    fn end_outage(&mut self, index: usize, at_secs: f64) {
        let source = &mut self.sources[index];
        if let Some((from_secs, device)) = source.outage_from.take() {
            self.quality.outages.push(Outage {
                source: source.kind(),
                device,
                from_secs,
                to_secs: at_secs.max(from_secs),
            });
        }
    }

    fn close_outages(&mut self, stop_secs: f64) {
        for index in 0..self.sources.len() {
            self.end_outage(index, stop_secs);
        }
    }

    fn warn_no_outputs(&mut self, message: &str) {
        if !self.warned_no_outputs && !self.capture_failed {
            self.warned_no_outputs = true;
            (self.on_warning)(Warning::notice(message));
        }
    }

    fn stream_failed(&mut self, input: MixInput, generation: u32, message: &str) {
        let Some(index) = self.sources.iter().position(|s| s.input == input) else {
            return;
        };
        let source = &self.sources[index];
        if source.generation != generation || source.stream.is_none() {
            return;
        }
        error!("{:?} stream ({}) failed: {}", input, source.label, message);
        // An output that disappeared took its stream with it; that is the
        // device leaving, not a failure
        if source.device.is_some() && !self.output_present(index).unwrap_or(true) {
            self.output_gone(index);
            return;
        }
        self.mark_failed(index, message);
    }

    /// Whether a source's output device is still listed; None if the list
    /// itself can't be read.
    fn output_present(&self, index: usize) -> Option<bool> {
        let device = self.sources[index].device.as_ref()?;
        let mut devices = self.host.output_devices().ok()?;
        Some(devices.any(|listed| same_device(&listed, device)))
    }

    fn output_gone(&mut self, index: usize) {
        let now = self.now_secs();
        self.end_outage(index, now);
        let source = &mut self.sources[index];
        source.stream = None;
        source.state = SourceState::Gone;
        info!("Output '{}' went away", source.label);
        self.quality.devices_left.push(DeviceLeft {
            device: source.label.clone(),
            at_secs: now,
        });
        if self.running_outputs() == 0 {
            self.warn_no_outputs("Hiçbir ses çıkış cihazı kalmadı; bilgisayar sesi kaydedilmiyor.");
        }
    }

    fn reopen(&mut self, index: usize) {
        self.sources[index].last_attempt = Instant::now();
        if self.capture_failed || self.writer.is_none() {
            return;
        }
        match self.open_source(index) {
            // Recovered once it works; until then the outage goes on
            Ok(()) => self.source_starting(index),
            Err(e) => info!("Reopening {} failed: {}", self.sources[index].label, e),
        }
    }

    fn source_starting(&mut self, index: usize) {
        self.sources[index].state = SourceState::Starting {
            since: Instant::now(),
        };
    }

    /// A started stream works: ends the source's outage and says so.
    fn source_started(&mut self, index: usize) {
        let now = self.now_secs();
        // A device seen for the first time starts out failed but has no
        // outage; only a real one is worth a "reconnected" message
        let had_outage = self.sources[index].outage_from.is_some();
        self.end_outage(index, now);
        // Only outputs known to work count: one still starting may fail
        let no_outputs_before = self.active_outputs() == 0;
        self.sources[index].state = SourceState::Active;
        let source = &self.sources[index];
        let message = match source.input {
            MixInput::Microphone => Some(format!("Mikrofon yeniden bağlandı ({}).", source.label)),
            MixInput::Output(_) if no_outputs_before && self.warned_no_outputs => Some(format!(
                "Bilgisayar sesi {} üzerinden kaydediliyor.",
                source.label
            )),
            MixInput::Output(_) if had_outage => Some(format!(
                "Bilgisayar sesi yeniden kaydediliyor ({}).",
                source.label
            )),
            MixInput::Output(_) => None,
        };
        if matches!(source.input, MixInput::Output(_)) {
            self.warned_no_outputs = false;
        }
        if let Some(message) = message {
            (self.on_warning)(Warning::notice(message));
        }
    }

    /// Brings the output streams in line with the active output devices:
    /// new devices are captured, devices that left are closed, devices that
    /// came back are reopened.
    fn refresh_outputs(&mut self) {
        self.last_device_poll = Instant::now();
        // After stop or a failed write nothing is captured any more, so a
        // late device notice must not open streams again
        if !self.spec.system_audio || self.capture_failed || self.writer.is_none() {
            return;
        }
        // If the list can't be read, keep every stream as it is
        let devices: Vec<Device> = match self.host.output_devices() {
            Ok(devices) => devices.collect(),
            Err(e) => {
                warn!("Could not list output devices: {}", e);
                return;
            }
        };

        for index in 0..self.sources.len() {
            let Some(device) = self.sources[index].device.as_ref() else {
                continue;
            };
            let listed = devices
                .iter()
                .find(|listed| same_device(listed, device))
                .cloned();
            let present = listed.is_some();
            match (self.sources[index].state, present) {
                (SourceState::Gone, true) => {
                    // Same endpoint, but open it through the fresh handle:
                    // the old one belongs to the device before it left
                    self.sources[index].device = listed;
                    match self.open_source(index) {
                        Ok(()) => {
                            info!("Output '{}' is back", self.sources[index].label);
                            self.source_starting(index);
                        }
                        Err(e) => self.mark_failed(index, &e),
                    }
                }
                (
                    SourceState::Active | SourceState::Starting { .. } | SourceState::Failed,
                    false,
                ) => self.output_gone(index),
                _ => {}
            }
        }

        for device in devices {
            let known = self.sources.iter().any(|source| {
                source
                    .device
                    .as_ref()
                    .is_some_and(|d| same_device(d, &device))
            });
            if known {
                continue;
            }
            let index = self.add_output(device);
            info!("New output '{}'", self.sources[index].label);
            match self.open_source(index) {
                Ok(()) => self.source_starting(index),
                Err(e) => self.mark_failed(index, &e),
            }
        }
    }

    /// Opens (or reopens) a source as a new generation and starts it.
    fn open_source(&mut self, index: usize) -> Result<(), String> {
        let input = self.sources[index].input;
        let (device, config) = match &self.sources[index].device {
            None => {
                // By the selected name: "default" may mean another
                // microphone than it did when the recording started
                let selected = self.spec.microphone.as_deref().unwrap_or("default");
                let device = find_microphone(&self.host, selected)?;
                let config = device
                    .default_input_config()
                    .map_err(|e| format!("Failed to read microphone format: {}", e))?;
                if let Ok(name) = device.name() {
                    self.sources[index].label = name;
                }
                (device, config)
            }
            Some(device) => {
                // Loopback has to use the output's own mix format
                let config = device
                    .default_output_config()
                    .map_err(|e| format!("Failed to read output device format: {}", e))?;
                (device.clone(), config)
            }
        };

        let source = &mut self.sources[index];
        let generation = source.generation.wrapping_add(1);
        // Stop the old stream before the new one starts
        source.stream = None;
        let stream = build_stream(&device, &config, input, generation, self.callbacks.clone())?;
        stream
            .play()
            .map_err(|e| format!("Failed to start {:?} stream: {}", input, e))?;

        info!(
            "{:?} capture from '{}' ({} Hz, {} ch, {:?}), generation {}",
            input,
            source.label,
            config.sample_rate().0,
            config.channels(),
            config.sample_format(),
            generation
        );
        source.generation = generation;
        source.stream = Some(stream);
        Ok(())
    }
}

/// Whether two devices are the same endpoint. WASAPI compares endpoint IDs,
/// so two outputs with the same name stay apart; other hosts fall back to
/// the name.
// Without the ASIO feature WASAPI is the only Windows host, so the match
// below can never fail there
#[allow(irrefutable_let_patterns)]
fn same_device(a: &Device, b: &Device) -> bool {
    #[cfg(windows)]
    {
        use cpal::platform::DeviceInner;
        if let (DeviceInner::Wasapi(a), DeviceInner::Wasapi(b)) = (a.as_inner(), b.as_inner()) {
            return a == b;
        }
    }
    matches!((a.name(), b.name()), (Ok(a), Ok(b)) if a == b)
}

fn find_microphone(host: &cpal::Host, name: &str) -> Result<Device, String> {
    if name.eq_ignore_ascii_case("default") {
        return host
            .default_input_device()
            .ok_or_else(|| "No default microphone available".to_string());
    }
    host.input_devices()
        .map_err(|e| format!("Failed to list microphones: {}", e))?
        .find(|device| device.name().map_or(false, |n| n == name))
        .ok_or_else(|| format!("Microphone '{}' not found", name))
}

fn build_stream(
    device: &Device,
    config: &SupportedStreamConfig,
    input: MixInput,
    generation: u32,
    callbacks: CallbackContext,
) -> Result<Stream, String> {
    macro_rules! build {
        ($sample:ty) => {
            build_typed_stream::<$sample>(device, config, input, generation, callbacks)
        };
    }
    match config.sample_format() {
        SampleFormat::I8 => build!(i8),
        SampleFormat::I16 => build!(i16),
        SampleFormat::I24 => build!(cpal::I24),
        SampleFormat::I32 => build!(i32),
        SampleFormat::I64 => build!(i64),
        SampleFormat::U8 => build!(u8),
        SampleFormat::U16 => build!(u16),
        SampleFormat::U32 => build!(u32),
        SampleFormat::U64 => build!(u64),
        SampleFormat::F32 => build!(f32),
        SampleFormat::F64 => build!(f64),
        other => Err(format!(
            "Unsupported {:?} sample format: {:?}",
            input, other
        )),
    }
}

fn build_typed_stream<T>(
    device: &Device,
    config: &SupportedStreamConfig,
    input: MixInput,
    generation: u32,
    callbacks: CallbackContext,
) -> Result<Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let format = (config.sample_rate().0, config.channels());
    let errors = callbacks.control.clone();
    let mut reported_invalid_timestamp = false;
    device
        .build_input_stream(
            &config.config(),
            move |data: &[T], callback_info: &cpal::InputCallbackInfo| {
                let invalid = callbacks.push(input, generation, format, data, callback_info);
                // Logging could block the audio thread, so the worker does it
                if let (Some(lag_secs), false) = (invalid, reported_invalid_timestamp) {
                    reported_invalid_timestamp = true;
                    let _ = callbacks.control.send(Control::InvalidTimestamp {
                        input,
                        generation,
                        lag_secs,
                    });
                }
            },
            move |err| {
                let _ = errors.send(Control::StreamError {
                    input,
                    generation,
                    message: err.to_string(),
                });
            },
            None,
        )
        .map_err(|e| format!("Failed to build {:?} stream: {}", input, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(output_rate: u32, speech_model: Option<&str>) -> CaptureSpec {
        CaptureSpec {
            microphone: Some("default".to_string()),
            system_audio: true,
            output_rate,
            speech_model: speech_model.map(PathBuf::from),
        }
    }

    #[test]
    fn a_block_without_a_capture_time_began_its_length_before_the_callback() {
        assert_eq!(block_start(2.0, Some(0.017), 0.01), (2.0 - 0.017, true));
        assert_eq!(block_start(2.0, None, 0.01), (2.0 - 0.01, false));
    }

    #[test]
    fn the_last_microphone_block_is_kept_up_to_the_stop() {
        use crate::recorder::mix_core::{BlockInfo, MixInput, Timeline};
        // Recordings 1 s and 8 ms long. Each one's last 10 ms microphone
        // block really starts 5 ms before the stop, holds an impulse 2 ms in
        // (3 ms before the stop) and calls back once full, 5 ms after the
        // stop, timed by that callback. The data is laid out from the real
        // start, not from what `block_start` makes of the callback.
        for stop in [1.0_f64, 0.008] {
            let mut timeline = Timeline::new(16_000);
            let last_start = stop - 0.005;
            let blocks = (last_start / 0.01).floor() as usize + 1;
            for i in 0..blocks {
                let real_start = last_start - (blocks - 1 - i) as f64 * 0.01;
                let mut data = vec![0.0f32; 160];
                if i == blocks - 1 {
                    data[32] = 0.9;
                }
                let callback_at = real_start + 0.01;
                let (start_secs, timed_by_capture) = block_start(callback_at, None, 0.01);
                let info = BlockInfo {
                    input: MixInput::Microphone,
                    generation: 0,
                    start_secs,
                    timed_by_capture,
                    sample_rate: 16_000,
                    channels: 1,
                };
                timeline.push(info, &data).unwrap();
            }
            let impulse = ((stop - 0.003) * 16_000.0).round() as usize;
            let out = timeline.finish(stop).unwrap();
            let peak = (0..out.len())
                .max_by(|&a, &b| out[a].abs().total_cmp(&out[b].abs()))
                .unwrap();
            assert!(out[peak] > 0.5, "stop {stop}: impulse kept");
            assert!(
                peak.abs_diff(impulse) <= 1,
                "stop {stop}: at {peak}, not {impulse}"
            );
        }
    }

    #[test]
    fn a_stop_waits_for_every_running_stream_a_little() {
        let ms = Duration::from_millis;
        let stop = 10.0;
        // A stream that sent nothing yet (or has been idle) gets the minimum
        assert!(keep_waiting_at_stop(ms(0), true, [], stop));
        assert!(keep_waiting_at_stop(
            ms(59),
            true,
            [f64::NEG_INFINITY, 5.0],
            stop
        ));
        assert!(!keep_waiting_at_stop(ms(60), true, [5.0], stop));
        // No stream running: nothing to wait for
        assert!(!keep_waiting_at_stop(ms(0), false, [], stop));
        // One whose newest block ends short of the stop is waited for, up
        // to the maximum
        assert!(keep_waiting_at_stop(ms(100), true, [stop - 0.02], stop));
        assert!(keep_waiting_at_stop(ms(100), false, [stop - 0.02], stop));
        assert!(!keep_waiting_at_stop(ms(250), true, [stop - 0.02], stop));
        // Already past the stop, or long gone quiet: not
        assert!(!keep_waiting_at_stop(
            ms(100),
            true,
            [stop + 0.001, stop - 1.0],
            stop
        ));
        // A stop the worker got to late has had its minimum already
        assert!(!keep_waiting_at_stop(ms(300), true, [], stop));
    }

    fn mic_error(generation: u32, message: &str) -> Control {
        Control::StreamError {
            input: MixInput::Microphone,
            generation,
            message: message.to_string(),
        }
    }

    /// `await_start` as the microphone uses it: generation 2 is the one
    /// started; `messages` are taken in order, `delivered_after` is how many
    /// times it is asked before the stream has delivered
    fn wait_for_mic(
        mut messages: Vec<Control>,
        delivered_after: Option<usize>,
        timeout: Duration,
    ) -> (Result<(), StartFailure>, Vec<String>) {
        messages.reverse();
        let mut asked = 0;
        let mut others = Vec::new();
        let result = await_start(
            timeout,
            || {
                asked += 1;
                delivered_after.is_some_and(|after| asked > after)
            },
            |_wait| messages.pop(),
            |message| match message {
                Control::StreamError {
                    input: MixInput::Microphone,
                    generation: 2,
                    message,
                } => Some(message.clone()),
                _ => None,
            },
            |message| {
                others.push(match message {
                    Control::StreamError {
                        input, generation, ..
                    } => format!("{input:?}/{generation}"),
                    Control::DevicesChanged => "devices".to_string(),
                    _ => "other".to_string(),
                })
            },
        );
        (result, others)
    }

    #[test]
    fn a_microphone_start_waits_for_its_first_audio() {
        let long = Duration::from_secs(5);
        // Delivers on the third look; meanwhile an output's error and a
        // device notice are handled as usual
        let (result, others) = wait_for_mic(
            vec![
                Control::StreamError {
                    input: MixInput::Output(0),
                    generation: 1,
                    message: "gone".into(),
                },
                Control::DevicesChanged,
            ],
            Some(2),
            long,
        );
        assert_eq!(result, Ok(()));
        assert_eq!(others, ["Output(0)/1", "devices"]);
        // Its own stream's error ends the wait with the real reason; an old
        // stream's error doesn't
        let (result, others) = wait_for_mic(
            vec![mic_error(1, "old"), mic_error(2, "AUDCLNT_E_DEVICE_IN_USE")],
            None,
            long,
        );
        assert_eq!(
            result,
            Err(StartFailure::Error("AUDCLNT_E_DEVICE_IN_USE".into()))
        );
        assert_eq!(others, ["Microphone/1"]);
        // It delivered once and failed right after: the queued failure wins
        let (result, _) = wait_for_mic(vec![mic_error(2, "failed")], Some(0), long);
        assert_eq!(result, Err(StartFailure::Error("failed".into())));
        // Nothing within the time: silent
        let (result, _) = wait_for_mic(vec![], None, Duration::from_millis(30));
        assert_eq!(result, Err(StartFailure::Silent));
    }

    #[test]
    fn queued_failures_are_taken_without_waiting() {
        let (sender, receiver) = mpsc::channel();
        // Idle loopback, no errors: nothing to wait for
        let started = Instant::now();
        let failures = take_queued_failures(&receiver, |_| panic!("no message"));
        assert!(failures.is_empty());
        assert!(started.elapsed() < Duration::from_millis(5));
        // Every output reported an error: each is taken and handled,
        // with the device notice in between
        for message in [
            Control::StreamError {
                input: MixInput::Output(0),
                generation: 1,
                message: "AUDCLNT_E_DEVICE_INVALIDATED".into(),
            },
            Control::DevicesChanged,
            Control::StreamError {
                input: MixInput::Output(1),
                generation: 1,
                message: "AUDCLNT_E_SERVICE_NOT_RUNNING".into(),
            },
        ] {
            sender.send(message).unwrap();
        }
        let mut handled = 0;
        let failures = take_queued_failures(&receiver, |_| handled += 1);
        assert_eq!(handled, 3);
        assert_eq!(
            failures,
            [
                (
                    MixInput::Output(0),
                    "AUDCLNT_E_DEVICE_INVALIDATED".to_string()
                ),
                (
                    MixInput::Output(1),
                    "AUDCLNT_E_SERVICE_NOT_RUNNING".to_string()
                ),
            ]
        );
    }

    #[test]
    fn system_audio_alone_needs_a_running_output_to_start() {
        let reasons = ["Hoparlör: AUDCLNT_E_DEVICE_INVALIDATED".to_string()];
        assert_eq!(start_with_outputs(true, 0, &reasons), Ok(()));
        assert_eq!(start_with_outputs(false, 1, &[]), Ok(()));
        assert_eq!(
            start_with_outputs(false, 0, &reasons),
            Err("Could not record any output: Hoparlör: AUDCLNT_E_DEVICE_INVALIDATED".to_string())
        );
        assert_eq!(
            start_with_outputs(false, 0, &[]),
            Err("No output device to record system audio from".to_string())
        );
    }

    /// A worker with one running microphone and no real stream, 16 kHz,
    /// writing `recording.wav` in the temporary folder it returns
    fn worker_without_streams(
        name: &str,
        shared: Arc<Shared>,
        audio: SyncSender<AudioBlock>,
        warnings: Arc<Mutex<Vec<String>>>,
    ) -> (Worker, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "enginecheck-{}-{}",
            name,
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("recording.wav");
        let _ = std::fs::remove_file(&path);
        // No stream ever reports here
        let (control, _) = mpsc::channel();
        let worker = Worker {
            spec: CaptureSpec {
                microphone: Some("mic".into()),
                system_audio: false,
                output_rate: 16_000,
                speech_model: None,
            },
            host: cpal::default_host(),
            timeline: Timeline::new(16_000),
            writer: Some(WavWriter::new(path, 16_000, 1).unwrap()),
            shared: shared.clone(),
            callbacks: CallbackContext {
                shared,
                audio,
                control,
            },
            on_warning: Box::new(move |warning| warnings.lock().unwrap().push(warning.message)),
            sources: vec![SourceSlot {
                input: MixInput::Microphone,
                label: "mic".into(),
                device: None,
                generation: 1,
                stream: None,
                state: SourceState::Active,
                last_attempt: Instant::now(),
                outage_from: None,
            }],
            _device_watch: None,
            next_output: 0,
            quality: RecordingQuality::default(),
            capture_failed: false,
            warned_no_outputs: false,
            reported_dropped: 0,
            last_dropped_report: None,
            last_device_poll: Instant::now(),
            latest_block_end: HashMap::new(),
            speech: None,
        };
        (worker, dir)
    }

    /// A 10 ms microphone block of that worker's stream
    fn microphone_block(start_secs: f64) -> AudioBlock {
        AudioBlock {
            info: BlockInfo {
                input: MixInput::Microphone,
                generation: 1,
                start_secs,
                timed_by_capture: true,
                sample_rate: 16_000,
                channels: 1,
            },
            samples: vec![0.1; 160],
        }
    }

    /// Frames in a WAV file: what its header says, and what is really there
    fn wav_frames(path: &std::path::Path) -> (usize, usize) {
        let bytes = std::fs::read(path).unwrap();
        let frame = u16::from_le_bytes(bytes[32..34].try_into().unwrap()) as usize;
        let declared = u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize;
        (declared / frame, (bytes.len() - 44) / frame)
    }

    #[test]
    fn a_block_after_the_stop_does_not_lengthen_the_file() {
        let shared = Arc::new(Shared::default());
        // 30 s came in and none of it was written yet; the stop is 30.005 s
        // in, and a block captured after it still waits in the channel
        let start = Instant::now().checked_sub(Duration::from_secs(40)).unwrap();
        shared.start.set(start).unwrap();
        shared.accepting.store(true, Ordering::Release);
        let (audio_tx, audio_rx) = mpsc::sync_channel(8);
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let (mut worker, dir) =
            worker_without_streams("stop", shared.clone(), audio_tx.clone(), warnings.clone());
        for i in 0..3_000 {
            let block = microphone_block(i as f64 * 0.01);
            worker.timeline.push(block.info, &block.samples).unwrap();
        }
        shared.queued.fetch_add(1, Ordering::AcqRel);
        audio_tx.try_send(microphone_block(30.01)).unwrap();
        let stop = start + Duration::from_secs_f64(30.005);
        let finished = worker.finish(stop, &audio_rx).unwrap();
        let frames = wav_frames(&dir.join("recording.wav"));
        let _ = std::fs::remove_dir_all(&dir);
        // Exactly up to the stop, in the file itself too
        assert_eq!(frames, (480_080, 480_080));
        assert_eq!(finished.duration_seconds, 480_080.0 / 16_000.0);
        assert!(finished.quality.outages.is_empty());
        assert!(warnings.lock().unwrap().is_empty());
    }

    #[test]
    fn a_stop_right_after_waking_keeps_the_left_out_time() {
        let shared = Arc::new(Shared::default());
        // The recording began 40 s ago and nothing was written since: the
        // computer slept right after its first second
        let start = Instant::now().checked_sub(Duration::from_secs(40)).unwrap();
        shared.start.set(start).unwrap();
        shared.accepting.store(true, Ordering::Release);
        let (audio_tx, audio_rx) = mpsc::sync_channel(8);
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let (mut worker, dir) = worker_without_streams("woke", shared, audio_tx, warnings.clone());
        for i in 0..100 {
            let block = microphone_block(i as f64 * 0.01);
            worker.timeline.push(block.info, &block.samples).unwrap();
        }
        let finished = worker.finish(Instant::now(), &audio_rx).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        // The second before the sleep and one after it; the rest left out,
        // and the outage kept although the stop closed the streams first
        assert!(
            (2.0..2.02).contains(&finished.duration_seconds),
            "{}",
            finished.duration_seconds
        );
        assert_eq!(finished.quality.outages.len(), 1);
        let outage = &finished.quality.outages[0];
        assert_eq!(
            (outage.source, outage.device.as_str()),
            ("microphone", "mic")
        );
        assert!((outage.from_secs - 1.0).abs() < 0.02 && outage.to_secs > 38.9);
        let warnings = warnings.lock().unwrap();
        assert_eq!(warnings.len(), 1);
        assert!(
            warnings[0].starts_with("Kayıt 38 sn boyunca ses almadı"),
            "{}",
            warnings[0]
        );
    }

    #[test]
    fn an_outage_names_the_microphone_that_failed() {
        let shared = Arc::new(Shared::default());
        shared.start.set(Instant::now()).unwrap();
        let (audio_tx, _audio_rx) = mpsc::sync_channel(8);
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let (mut worker, dir) =
            worker_without_streams("renamed", shared, audio_tx, warnings.clone());
        worker.sources[0].label = "Kulaklık".into();
        worker.mark_failed(0, "unplugged");
        // What reopening does when the default is another microphone by then
        worker.sources[0].label = "Dizüstü".into();
        worker.source_started(0);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(worker.quality.outages.len(), 1);
        assert_eq!(worker.quality.outages[0].device, "Kulaklık");
        assert_eq!(
            *warnings.lock().unwrap(),
            [
                "Mikrofon bağlantısı kesildi (Kulaklık: unplugged). Yeniden bağlanmaya çalışılıyor.",
                "Mikrofon yeniden bağlandı (Dizüstü)."
            ]
        );
    }

    #[test]
    fn a_left_out_stretch_reads_naturally() {
        assert_eq!(span_text(42.4), "42 sn");
        assert_eq!(span_text(95.0), "2 dk");
        assert_eq!(span_text(8.0 * 3600.0 + 125.0), "8 sa 2 dk");
    }

    #[test]
    fn a_starting_stream_settles() {
        let ms = Duration::from_millis;
        // The microphone: once it delivers, failed if it doesn't in time
        assert_eq!(starting_outcome(true, ms(10), true), Some(true));
        assert_eq!(starting_outcome(true, ms(1_999), false), None);
        assert_eq!(
            starting_outcome(true, MIC_START_TIMEOUT, false),
            Some(false)
        );
        // An output: once it delivers, or after a while without an error
        // (idle loopback sends nothing)
        assert_eq!(starting_outcome(false, ms(10), true), Some(true));
        assert_eq!(starting_outcome(false, ms(499), false), None);
        assert_eq!(
            starting_outcome(false, OUTPUT_START_CONFIRM, false),
            Some(true)
        );
    }

    #[test]
    fn the_speech_detector_runs_only_at_its_own_rate_with_a_model() {
        assert!(speech_feed(&spec(16_000, None)).is_none());
        assert!(speech_feed(&spec(48_000, Some("C:/model.onnx"))).is_none());
        assert!(speech_feed(&spec(44_100, Some("C:/model.onnx"))).is_none());
        // A model file that doesn't load still starts the feed; its result
        // is then None
        let feed = speech_feed(&spec(16_000, Some("C:/nowhere/model.onnx"))).unwrap();
        assert_eq!(feed.finish(Duration::from_secs(5)), None);
    }
}
