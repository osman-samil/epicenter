//! Recording engine: one worker thread owns the cpal streams, the timeline
//! and the WAV file for a single recording.
//!
//! Stream callbacks only timestamp their buffers and hand them over a bounded
//! channel, so they never wait on the mixer or the disk. Commands and stream
//! errors use a separate channel, so a full audio channel cannot cost control
//! of the recording. Sources that fail are reopened, and system audio follows
//! the Windows default output when it changes.

use crate::recorder::mix_core::{BlockInfo, MixInput, Timeline, TimelineStats};
use crate::recorder::wav_writer::WavWriter;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{
    Device, FromSample, Sample, SampleFormat, SizedSample, Stream, SupportedStreamConfig,
};
use log::{error, info, warn};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Audio is written this far behind real time, so blocks that arrive a
/// little late still land in the mix instead of being dropped
const WRITE_DELAY_SECONDS: f64 = 0.5;

/// After stop, how long to wait for blocks captured before the stop moment
const STOP_GRACE: Duration = Duration::from_millis(250);

/// Buffers waiting for the worker; about 2.5 s of 10 ms blocks per source
const AUDIO_CHANNEL_BLOCKS: usize = 512;

const DEFAULT_OUTPUT_POLL: Duration = Duration::from_secs(1);
const REOPEN_INTERVAL: Duration = Duration::from_secs(2);
const DROPPED_REPORT_INTERVAL: Duration = Duration::from_secs(10);

/// A capture timestamp further behind its callback than this is broken
/// (some drivers report 0); the block is then timed by its callback
const MAX_CAPTURE_LAG_SECONDS: f64 = 0.5;

/// Called on the worker thread with a message for the user.
pub type WarningSink = Box<dyn Fn(String) + Send + 'static>;

/// What one recording captures.
pub struct CaptureSpec {
    /// Microphone by device name ("default" for the system default)
    pub microphone: Option<String>,
    /// Also capture what the default output device plays (WASAPI loopback)
    pub system_audio: bool,
    /// The recording is written as mono at this rate
    pub output_rate: u32,
}

/// Result of a stopped recording.
#[derive(Debug)]
pub struct Finished {
    pub sample_rate: u32,
    pub duration_seconds: f32,
    /// The first failed write, if any; the file keeps what was written
    pub write_error: Option<String>,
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
                Ok(worker) => {
                    let _ = ready_tx.send(Ok(()));
                    worker
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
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
        // first callback may carry no time at all; both count as no lag
        let mut capture_lag = timestamp
            .callback
            .duration_since(&timestamp.capture)
            .unwrap_or_default()
            .as_secs_f64();
        let mut invalid_lag = None;
        if capture_lag > MAX_CAPTURE_LAG_SECONDS {
            invalid_lag = Some(capture_lag);
            capture_lag = 0.0;
        }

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
                start_secs: since_start - capture_lag,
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

/// One capture source and the stream currently feeding it.
struct SourceSlot {
    input: MixInput,
    /// Device name it was opened with; for system audio, the output in use
    device_name: String,
    generation: u32,
    stream: Option<Stream>,
    /// Set while the stream is down and being reopened
    failed_at: Option<Instant>,
    last_attempt: Instant,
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
    write_error: Option<String>,
    reported_dropped: u64,
    last_dropped_report: Option<Instant>,
    last_output_poll: Instant,
    /// Capture time (from recording start) of the newest block per source
    latest_block_end: [f64; 2],
}

impl Worker {
    fn open(
        spec: CaptureSpec,
        writer: WavWriter,
        shared: Arc<Shared>,
        callbacks: CallbackContext,
        on_warning: WarningSink,
    ) -> Result<Self, String> {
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
            write_error: None,
            reported_dropped: 0,
            last_dropped_report: None,
            last_output_poll: Instant::now(),
            latest_block_end: [f64::NEG_INFINITY; 2],
        };

        if let Some(name) = worker.spec.microphone.clone() {
            worker.sources.push(SourceSlot {
                input: MixInput::Microphone,
                device_name: name,
                generation: 0,
                stream: None,
                failed_at: None,
                last_attempt: Instant::now(),
            });
        }
        if worker.spec.system_audio {
            worker.sources.push(SourceSlot {
                input: MixInput::System,
                device_name: String::new(),
                generation: 0,
                stream: None,
                failed_at: None,
                last_attempt: Instant::now(),
            });
        }
        if worker.sources.is_empty() {
            return Err("Nothing to record: no microphone and no system audio".to_string());
        }

        for index in 0..worker.sources.len() {
            worker.open_source(index)?;
        }
        Ok(worker)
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
                self.sources.iter_mut().for_each(|source| source.stream = None);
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
        let slot = &mut self.latest_block_end[match info.input {
            MixInput::Microphone => 0,
            MixInput::System => 1,
        }];
        *slot = slot.max(end);

        if let Err(e) = self.timeline.push(info, &block.samples) {
            error!("Failed to mix {:?} audio: {}", info.input, e);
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
        // Nothing left to do once the file is closed by stop or cancel
        if self.writer.is_none() {
            return;
        }
        // While blocks still wait in the channel, their time may lie before
        // the write limit; writing now would turn them into silence
        let caught_up = self.shared.queued.load(Ordering::Acquire) == 0;
        if let (Some(start), true) = (self.shared.start.get(), caught_up) {
            if self.shared.accepting.load(Ordering::Acquire) {
                let until = start.elapsed().as_secs_f64() - WRITE_DELAY_SECONDS;
                match self.timeline.drain_until(until) {
                    Ok(samples) => self.write(&samples),
                    Err(e) => error!("Failed to mix audio: {}", e),
                }
            }
        }

        self.report_dropped_blocks();

        if self.last_output_poll.elapsed() >= DEFAULT_OUTPUT_POLL {
            self.last_output_poll = Instant::now();
            self.follow_default_output();
        }

        for index in 0..self.sources.len() {
            let source = &self.sources[index];
            if source.failed_at.is_some() && source.last_attempt.elapsed() >= REOPEN_INTERVAL {
                self.reopen(index);
            }
        }
    }

    fn finish(&mut self, at: Instant, audio: &Receiver<AudioBlock>) -> Result<Finished, String> {
        let Some(&start) = self.shared.start.get() else {
            return Err("Recording was never started".to_string());
        };
        let stop_secs = at.saturating_duration_since(start).as_secs_f64();

        // Wait briefly for blocks captured before the stop moment. Only
        // sources that delivered recently are waited for: idle loopback
        // sends nothing
        let deadline = Instant::now() + STOP_GRACE;
        while Instant::now() < deadline {
            let waiting = self.latest_block_end.iter().any(|&end| {
                end.is_finite() && end < stop_secs && end > stop_secs - WRITE_DELAY_SECONDS
            });
            if !waiting {
                break;
            }
            if let Ok(block) = audio.recv_timeout(Duration::from_millis(10)) {
                self.push(block);
            }
        }
        self.stop_streams_and_drain(audio);

        let samples = self.timeline.finish(stop_secs)?;
        self.write(&samples);
        let stats = self.timeline.stats();
        if stats != TimelineStats::default() {
            info!("Recording timeline: {:?}", stats);
        }
        // Filled gaps are normal (idle loopback sends nothing); audio that
        // arrived after its place was written is lost, so say so
        if stats.late_samples > 0 {
            let lost_ms = stats.late_samples * 1000 / self.spec.output_rate.max(1) as u64;
            (self.on_warning)(format!(
                "Kayıtta yaklaşık {} ms ses geç ulaştığı için kaydedilemedi.",
                lost_ms.max(1)
            ));
        }

        let mut writer = self
            .writer
            .take()
            .ok_or_else(|| "Recording file is already closed".to_string())?;
        writer
            .finalize()
            .map_err(|e| format!("Failed to finalize WAV: {}", e))?;
        let (sample_rate, _, duration_seconds) = writer.get_metadata();
        if let Some(e) = &self.write_error {
            warn!("Recording finished after a write error: {}", e);
        }
        Ok(Finished {
            sample_rate,
            duration_seconds,
            write_error: self.write_error.clone(),
        })
    }

    /// Closes the streams, then takes every block they sent. Closing waits
    /// for running callbacks, so nothing they captured is left behind. It
    /// also releases the devices (and the microphone-in-use indicator).
    fn stop_streams_and_drain(&mut self, audio: &Receiver<AudioBlock>) {
        self.sources.iter_mut().for_each(|source| source.stream = None);
        self.shared.accepting.store(false, Ordering::Release);
        for block in audio.try_iter() {
            self.push(block);
        }
    }

    /// Keeps whatever was recorded when the session closes without a stop.
    fn close_file_at_now(&mut self, audio: &Receiver<AudioBlock>) {
        let stop_secs = self
            .shared
            .start
            .get()
            .map(|start| start.elapsed().as_secs_f64());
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

    fn write(&mut self, samples: &[f32]) {
        if samples.is_empty() || self.write_error.is_some() {
            return;
        }
        let Some(writer) = self.writer.as_mut() else {
            return;
        };
        if let Err(e) = writer.write_samples_f32(samples) {
            let message = format!("Kayıt diske yazılamıyor: {}", e);
            error!("{}", message);
            (self.on_warning)(message.clone());
            self.write_error = Some(message);
        }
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
            (self.on_warning)(format!(
                "Bilgisayar yetişemediği için kayıttan yaklaşık {} ms ses atlandı.",
                lost * 10
            ));
            self.reported_dropped = dropped;
            self.last_dropped_report = Some(Instant::now());
        }
    }

    fn stream_failed(&mut self, input: MixInput, generation: u32, message: &str) {
        let Some(index) = self.sources.iter().position(|s| s.input == input) else {
            return;
        };
        let source = &mut self.sources[index];
        if source.generation != generation || source.stream.is_none() {
            return;
        }
        error!("{:?} stream failed: {}", input, message);
        source.stream = None;
        source.failed_at = Some(Instant::now());
        source.last_attempt = Instant::now();
        let warning = match input {
            MixInput::Microphone => format!(
                "Mikrofon bağlantısı kesildi ({}). Yeniden bağlanmaya çalışılıyor.",
                source.device_name
            ),
            MixInput::System => {
                "Sistem sesi kaydı kesildi. Yeniden bağlanmaya çalışılıyor.".to_string()
            }
        };
        (self.on_warning)(warning);
    }

    fn reopen(&mut self, index: usize) {
        self.sources[index].last_attempt = Instant::now();
        match self.open_source(index) {
            Ok(()) => {
                let source = &mut self.sources[index];
                source.failed_at = None;
                (self.on_warning)(match source.input {
                    MixInput::Microphone => {
                        format!("Mikrofon yeniden bağlandı ({}).", source.device_name)
                    }
                    MixInput::System => format!(
                        "Sistem sesi yeniden bağlandı ({}).",
                        source.device_name
                    ),
                });
            }
            Err(e) => info!("Reopening {:?} failed: {}", self.sources[index].input, e),
        }
    }

    /// Moves system audio to the new default output when it changes, so
    /// switching between headphones and speakers keeps both sides recorded.
    fn follow_default_output(&mut self) {
        let Some(index) = self
            .sources
            .iter()
            .position(|s| s.input == MixInput::System && s.stream.is_some())
        else {
            return;
        };
        let Some(current) = self
            .host
            .default_output_device()
            .and_then(|device| device.name().ok())
        else {
            return;
        };
        if current == self.sources[index].device_name {
            return;
        }
        info!(
            "Default output changed from '{}' to '{}'",
            self.sources[index].device_name, current
        );
        match self.open_source(index) {
            Ok(()) => (self.on_warning)(format!(
                "Sistem sesi artık {} üzerinden kaydediliyor.",
                self.sources[index].device_name
            )),
            Err(e) => {
                warn!("Could not follow the default output: {}", e);
                let source = &mut self.sources[index];
                source.stream = None;
                source.failed_at = Some(Instant::now());
                source.last_attempt = Instant::now();
            }
        }
    }

    /// Opens (or reopens) a source as a new generation and starts it.
    fn open_source(&mut self, index: usize) -> Result<(), String> {
        let input = self.sources[index].input;
        let (device, config) = match input {
            MixInput::Microphone => {
                let device = find_microphone(&self.host, &self.sources[index].device_name)?;
                let config = device
                    .default_input_config()
                    .map_err(|e| format!("Failed to read microphone format: {}", e))?;
                (device, config)
            }
            MixInput::System => {
                let device = self
                    .host
                    .default_output_device()
                    .ok_or_else(|| "No default output device for system audio".to_string())?;
                // Loopback has to use the output's own mix format
                let config = device
                    .default_output_config()
                    .map_err(|e| format!("Failed to read output device format: {}", e))?;
                (device, config)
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

        let name = device.name().unwrap_or_default();
        info!(
            "{:?} capture from '{}' ({} Hz, {} ch, {:?}), generation {}",
            input,
            name,
            config.sample_rate().0,
            config.channels(),
            config.sample_format(),
            generation
        );
        source.generation = generation;
        source.stream = Some(stream);
        if input == MixInput::System {
            source.device_name = name;
        }
        Ok(())
    }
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
        other => Err(format!("Unsupported {:?} sample format: {:?}", input, other)),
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
