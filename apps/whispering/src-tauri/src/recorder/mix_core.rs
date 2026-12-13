//! Places captured audio on one timeline and mixes it into a mono stream.
//!
//! Every block carries the time its first frame was captured, so sources line
//! up by when sound happened, not by when callbacks ran. Gaps (WASAPI loopback
//! sends nothing while no app plays sound) become silence, and slow drift
//! between a device clock and the system clock is corrected by nudging the
//! resampling ratio.
//!
//! No audio-backend types here, so this can be unit tested on its own;
//! `engine.rs` feeds it blocks from the cpal callbacks.

use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use std::collections::VecDeque;

/// Gaps this long or longer, and overlaps longer, are fixed at once
const JUMP_SECONDS: f64 = 0.1;

/// A block timed by its capture this far behind where the audio before it
/// ends may follow a short gap. cpal times loopback blocks only to about
/// ±10 ms (two in a row get the same time; up to 27 ms off was seen), so the
/// block waits for the next one: if that is this far behind too, both
/// timed by their capture, the gap is real. Blocks timed by their callback
/// (the microphone) can't tell a short gap from a late callback and only
/// take gaps of `JUMP_SECONDS` or more.
const SHORT_GAP_SECONDS: f64 = 0.015;

/// Time constant of the drift estimate: long enough that callback jitter
/// averages out and only a steady trend moves the ratio
const DRIFT_SMOOTHING_SECONDS: f64 = 5.0;

/// Correction strength: a 10 ms placement error changes the rate by 0.1 %
const DRIFT_GAIN_PER_SECOND: f64 = 0.1;

/// Largest rate change applied to correct drift
const MAX_DRIFT_CORRECTION: f64 = 0.005;

/// Resampler input chunk; short so little audio waits in the buffer
const CHUNK_SECONDS: f64 = 0.01;

/// The writer is never further than this behind the audio it is given, nor
/// fills more silence than this at once: further means the recorder stood
/// still (the computer slept, or the worker stalled). The empty time is then
/// left out of the recording instead of being held in memory and written.
const MAX_SPAN_SECONDS: f64 = 30.0;

/// After such a stop, the recording goes on this far before the audio that
/// woke it, so the other sources' first audio after it still has its place
const RESUME_MARGIN_SECONDS: f64 = 1.0;

/// Mixed samples above this level are compressed instead of clipped
const LIMITER_KNEE: f32 = 0.9;

/// Which stream a block came from: the microphone, or the loopback of one
/// output device (numbered by the engine, one number per device).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MixInput {
    Microphone,
    Output(u16),
}

impl MixInput {
    fn index(self) -> usize {
        match self {
            MixInput::Microphone => 0,
            MixInput::Output(n) => n as usize + 1,
        }
    }

    fn part(self) -> Part {
        match self {
            MixInput::Microphone => Part::Microphone,
            MixInput::Output(_) => Part::System,
        }
    }
}

/// Which of the two sums a source adds to: the microphone, or the system
/// audio (every output device together)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Part {
    Microphone,
    System,
}

/// A stretch of the timeline: the recording's mixed samples, and the
/// microphone's and system audio's samples they were mixed from (each the
/// same length, silence where a part had nothing).
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Drained {
    pub mix: Vec<f32>,
    pub microphone: Vec<f32>,
    pub system: Vec<f32>,
}

impl Drained {
    fn append(&mut self, mut later: Drained) {
        self.mix.append(&mut later.mix);
        self.microphone.append(&mut later.microphone);
        self.system.append(&mut later.system);
    }
}

/// Describes one buffer of interleaved samples from a stream callback.
#[derive(Clone, Copy, Debug)]
pub struct BlockInfo {
    pub input: MixInput,
    /// Bumped each time a stream is rebuilt, so blocks from an old stream
    /// that arrive late can be told apart and dropped
    pub generation: u32,
    /// Capture time of the first frame, in seconds from the recording start
    pub start_secs: f64,
    /// Whether `start_secs` comes from the device's capture time; otherwise
    /// it is when the callback ran, which the system may delay
    pub timed_by_capture: bool,
    pub sample_rate: u32,
    pub channels: u16,
}

/// Counters for logging and for telling the user about lost audio.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TimelineStats {
    /// Output samples that arrived after their position was already written
    pub late_samples: u64,
    /// Input frames dropped because a source ran ahead of its timestamps
    pub overlap_frames: u64,
    /// Times a gap in a source was filled with silence
    pub gaps_filled: u64,
}

/// Output waiting to be written, kept as two sums (the microphone, the
/// system audio) until it is mixed; index 0 is timeline sample `written`.
struct MixBuffer {
    microphone: VecDeque<f32>,
    system: VecDeque<f32>,
    written: i64,
    late_samples: u64,
    /// Timeline sample the recording stops at, once that is known: nothing
    /// at or past it is kept or handed out
    end: Option<i64>,
}

impl MixBuffer {
    fn add(&mut self, part: Part, at: i64, input: &[f32]) {
        let mut start = 0;
        if at < self.written {
            start = ((self.written - at) as usize).min(input.len());
            self.late_samples += start as u64;
        }
        // Past the stop: not part of the recording, however far after it
        // (no room is made for the time up to it)
        let stop = self.end.map_or(input.len(), |end| {
            (end - at).clamp(start as i64, input.len() as i64) as usize
        });
        let samples = match part {
            Part::Microphone => &mut self.microphone,
            Part::System => &mut self.system,
        };
        for (offset, &sample) in input[start..stop].iter().enumerate() {
            let index = (at + (start + offset) as i64 - self.written) as usize;
            if index >= samples.len() {
                samples.resize(index + 1, 0.0);
            }
            samples[index] += sample;
        }
    }

    /// Timeline sample right after the last one buffered
    fn buffered_end(&self) -> i64 {
        self.written + self.microphone.len().max(self.system.len()) as i64
    }

    /// Sets the stop (the earliest one given holds) and drops what was
    /// already buffered past it.
    fn end_at(&mut self, end: i64) {
        let end = self.end.map_or(end, |earlier| earlier.min(end));
        self.end = Some(end);
        let keep = (end - self.written).max(0) as usize;
        self.microphone.truncate(keep);
        self.system.truncate(keep);
    }

    /// Takes everything before timeline sample `until` (the stop at most),
    /// padding with silence.
    fn take_until(&mut self, until: i64) -> Drained {
        let until = self.end.map_or(until, |end| until.min(end));
        if until <= self.written {
            return Drained::default();
        }
        let count = (until - self.written) as usize;
        let take = |samples: &mut VecDeque<f32>| {
            let from_buffer = count.min(samples.len());
            let mut out: Vec<f32> = samples.drain(..from_buffer).collect();
            out.resize(count, 0.0);
            out
        };
        let microphone = take(&mut self.microphone);
        let system = take(&mut self.system);
        let mix = microphone
            .iter()
            .zip(&system)
            .map(|(m, s)| soft_limit(m + s))
            .collect();
        self.written = until;
        Drained {
            mix,
            microphone,
            system,
        }
    }
}

/// A block that may follow a short gap, waiting for the next one to tell.
struct HeldBlock {
    start_secs: f64,
    /// Mono input frames
    frames: Vec<f32>,
}

/// One source's resampler and its position on the timeline.
struct SourceTrack {
    /// The sum this source adds to
    part: Part,
    generation: u32,
    sample_rate: u32,
    channels: usize,
    resampler: SincFixedIn<f32>,
    /// Output rate over input rate at the nominal rates
    base_ratio: f64,
    /// Current drift correction applied on top of `base_ratio`
    rel_ratio: f64,
    chunk: usize,
    /// Mono input not yet resampled
    pending: Vec<f32>,
    /// Timeline index of the next sample the resampler emits. rubato keeps
    /// its output aligned with its input but holds back `output_delay()`
    /// samples until more input (or a flush) arrives
    cursor: i64,
    /// Whether `cursor` has been placed by the first audio inside the recording
    anchored: bool,
    /// Audio is waiting in `pending` or inside the resampler
    dirty: bool,
    /// Smoothed placement error in seconds (positive: placed too late)
    drift: f64,
    /// A block that came late enough to follow a short gap, until the next
    /// one (or the writer reaching it) decides
    held: Option<HeldBlock>,
}

impl SourceTrack {
    fn new(info: &BlockInfo, output_rate: u32) -> Result<Self, String> {
        let base_ratio = output_rate as f64 / info.sample_rate as f64;
        let chunk = ((info.sample_rate as f64 * CHUNK_SECONDS).round() as usize).max(16);
        let params = SincInterpolationParameters {
            sinc_len: 64,
            f_cutoff: 0.95,
            interpolation: SincInterpolationType::Linear,
            oversampling_factor: 128,
            window: WindowFunction::BlackmanHarris2,
        };
        let resampler = SincFixedIn::<f32>::new(base_ratio, 1.1, params, chunk, 1)
            .map_err(|e| format!("Failed to create resampler: {}", e))?;
        Ok(Self {
            part: info.input.part(),
            dirty: false,
            generation: info.generation,
            sample_rate: info.sample_rate,
            channels: info.channels.max(1) as usize,
            resampler,
            base_ratio,
            rel_ratio: 1.0,
            chunk,
            pending: Vec::with_capacity(chunk * 2),
            cursor: 0,
            anchored: false,
            drift: 0.0,
            held: None,
        })
    }

    fn ratio(&self) -> f64 {
        self.base_ratio * self.rel_ratio
    }

    /// Where the next input frame will land on the timeline: after what is
    /// held back inside the resampler and what is still in `pending`.
    fn next_input_position(&self) -> f64 {
        self.cursor as f64
            + self.resampler.output_delay() as f64
            + self.pending.len() as f64 * self.ratio()
    }

    /// Adds resampler output at `cursor`.
    fn emit(&mut self, mix: &mut MixBuffer, output: &[f32]) {
        mix.add(self.part, self.cursor, output);
        self.cursor += output.len() as i64;
    }

    /// Resamples every full chunk in `pending` onto the mix.
    fn process_full_chunks(&mut self, mix: &mut MixBuffer) -> Result<(), String> {
        while self.pending.len() >= self.chunk {
            let input: Vec<f32> = self.pending.drain(..self.chunk).collect();
            let output = self
                .resampler
                .process(&[input], None)
                .map_err(|e| format!("Resampling failed: {}", e))?;
            self.emit(mix, &output[0]);
        }
        Ok(())
    }

    /// Adds input frames after the ones before them.
    fn append(&mut self, mix: &mut MixBuffer, frames: &[f32]) -> Result<(), String> {
        self.pending.extend_from_slice(frames);
        self.dirty = true;
        self.process_full_chunks(mix)
    }

    /// Ends the audio before a gap where it belongs (what waits in `pending`
    /// and inside the resampler would otherwise come out after the gap) and
    /// starts afresh at `start_secs`, as a new source would.
    fn restart_after_gap(
        &mut self,
        mix: &mut MixBuffer,
        start_secs: f64,
        output_rate: f64,
    ) -> Result<(), String> {
        if self.dirty {
            self.flush(mix)?;
        }
        // Also brings the ratio back to nominal: the drift correction found
        // so far still holds for this device
        self.resampler.reset();
        if self.rel_ratio != 1.0 {
            self.resampler
                .set_resample_ratio_relative(self.rel_ratio, false)
                .map_err(|e| format!("Failed to adjust resampling ratio: {}", e))?;
        }
        self.cursor = (start_secs * output_rate).round() as i64;
        self.anchored = true;
        Ok(())
    }

    /// Places a held block by its own time, after a gap. False if none.
    fn place_held_after_gap(
        &mut self,
        mix: &mut MixBuffer,
        output_rate: f64,
    ) -> Result<bool, String> {
        let Some(held) = self.held.take() else {
            return Ok(false);
        };
        self.restart_after_gap(mix, held.start_secs, output_rate)?;
        self.append(mix, &held.frames)?;
        Ok(true)
    }

    /// Resamples whatever is left, including the resampler's own delay.
    fn flush(&mut self, mix: &mut MixBuffer) -> Result<(), String> {
        self.dirty = false;
        let tail: Vec<f32> = std::mem::take(&mut self.pending);
        let mut outputs = Vec::with_capacity(2);
        // rubato 0.15 rejects an empty input channel, so skip an empty tail
        if !tail.is_empty() {
            outputs.push(self.resampler.process_partial(Some(&[tail][..]), None));
        }
        outputs.push(self.resampler.process_partial::<Vec<f32>>(None, None));
        for output in outputs {
            let output = output.map_err(|e| format!("Resampling failed: {}", e))?;
            self.emit(mix, &output[0]);
        }
        Ok(())
    }

    fn update_drift(&mut self, error_secs: f64, block_secs: f64) -> Result<(), String> {
        let alpha = (block_secs / DRIFT_SMOOTHING_SECONDS).min(1.0);
        self.drift += (error_secs - self.drift) * alpha;
        let rel = (1.0 - DRIFT_GAIN_PER_SECOND * self.drift)
            .clamp(1.0 - MAX_DRIFT_CORRECTION, 1.0 + MAX_DRIFT_CORRECTION);
        if (rel - self.rel_ratio).abs() > 1e-6 {
            self.resampler
                .set_resample_ratio_relative(rel, true)
                .map_err(|e| format!("Failed to adjust resampling ratio: {}", e))?;
            self.rel_ratio = rel;
        }
        Ok(())
    }
}

/// Mono timeline for one recording. Sources are summed as they are, so a
/// source that is silent or gone neither lowers the others nor holds up
/// writing: time advances with the clock, not with any one source.
pub struct Timeline {
    output_rate: u32,
    /// Indexed by `MixInput::index`, grown as sources appear
    tracks: Vec<Option<SourceTrack>>,
    mix: MixBuffer,
    overlap_frames: u64,
    gaps_filled: u64,
    mono: Vec<f32>,
    /// Stretches (seconds from the start) left out because the recorder
    /// stood still, not yet reported
    skipped: Vec<(f64, f64)>,
}

impl Timeline {
    pub fn new(output_rate: u32) -> Self {
        Self {
            output_rate,
            tracks: Vec::new(),
            mix: MixBuffer {
                microphone: VecDeque::new(),
                system: VecDeque::new(),
                written: 0,
                late_samples: 0,
                end: None,
            },
            overlap_frames: 0,
            gaps_filled: 0,
            mono: Vec::new(),
            skipped: Vec::new(),
        }
    }

    /// Stretches left out since the last call (see `MAX_SPAN_SECONDS`)
    pub fn take_skipped(&mut self) -> Vec<(f64, f64)> {
        std::mem::take(&mut self.skipped)
    }

    /// The recording stops at `stop_secs`: from here on nothing at or past
    /// it is kept or handed out, whatever still arrives. Called again, the
    /// earliest stop holds.
    pub fn end_at(&mut self, stop_secs: f64) {
        let end = (stop_secs * self.output_rate as f64).floor() as i64;
        self.mix.end_at(end);
    }

    /// The recorder stood still: everything placed so far (and what the
    /// sources still hold), up to `limit` if given, is returned for writing,
    /// and the timeline goes on at `target`, leaving the empty time before
    /// it out. Never goes back.
    fn skip_to(&mut self, target: i64, limit: Option<i64>) -> Result<Drained, String> {
        let output_rate = self.output_rate as f64;
        for track in self.tracks.iter_mut().flatten() {
            if track.place_held_after_gap(&mut self.mix, output_rate)? {
                self.gaps_filled += 1;
            }
            if track.dirty {
                track.flush(&mut self.mix)?;
            }
        }
        let end = self.mix.buffered_end();
        let before = self
            .mix
            .take_until(limit.map_or(end, |limit| end.min(limit)));
        // Not past the stop either: the rest up to it is still to be written
        let target = self.mix.end.map_or(target, |stop| target.min(stop));
        if target > self.mix.written {
            self.skipped.push((
                self.mix.written as f64 / output_rate,
                target as f64 / output_rate,
            ));
            self.mix.written = target;
        }
        Ok(before)
    }

    pub fn stats(&self) -> TimelineStats {
        TimelineStats {
            late_samples: self.mix.late_samples,
            overlap_frames: self.overlap_frames,
            gaps_filled: self.gaps_filled,
        }
    }

    /// Adds one callback buffer of interleaved samples. Returns audio to
    /// write right away if this block came after the recorder stood still
    /// (see `MAX_SPAN_SECONDS`).
    pub fn push(
        &mut self,
        info: BlockInfo,
        interleaved: &[f32],
    ) -> Result<Option<Drained>, String> {
        let output_rate = self.output_rate as f64;
        let index = info.input.index();
        if index >= self.tracks.len() {
            self.tracks.resize_with(index + 1, || None);
        }

        let is_stale = self.tracks[index]
            .as_ref()
            .is_some_and(|track| info.generation < track.generation);
        if is_stale {
            return Ok(None);
        }
        // Far beyond what is written: hand over what came before and leave
        // the empty time out. A block stamped after the stop counts as at
        // the stop here, as writing up to the stop would
        let position = (info.start_secs * output_rate).round() as i64;
        let position = self.mix.end.map_or(position, |stop| position.min(stop));
        let mut handed_over = None;
        if position - self.mix.written > (MAX_SPAN_SECONDS * output_rate) as i64 {
            let target = position - (RESUME_MARGIN_SECONDS * output_rate) as i64;
            handed_over = Some(self.skip_to(target, None)?);
        }
        self.place(info, interleaved)?;
        Ok(handed_over)
    }

    fn place(&mut self, info: BlockInfo, interleaved: &[f32]) -> Result<(), String> {
        let output_rate = self.output_rate as f64;
        let index = info.input.index();
        let slot = &mut self.tracks[index];
        let needs_new_track = slot.as_ref().map_or(true, |track| {
            info.generation > track.generation
                || info.sample_rate != track.sample_rate
                || info.channels.max(1) as usize != track.channels
        });
        if needs_new_track {
            if let Some(old) = slot.as_mut() {
                // Its held block is the last audio of the old stream
                if old.place_held_after_gap(&mut self.mix, output_rate)? {
                    self.gaps_filled += 1;
                }
                old.flush(&mut self.mix)?;
            }
            *slot = Some(SourceTrack::new(&info, self.output_rate)?);
        }
        let track = slot.as_mut().expect("track was just created");

        // Downmix to mono
        self.mono.clear();
        self.mono.extend(
            interleaved
                .chunks_exact(track.channels)
                .map(|frame| frame.iter().sum::<f32>() / track.channels as f32),
        );
        let mut frames: &[f32] = &self.mono;
        let input_rate = info.sample_rate as f64;
        let block_secs = frames.len() as f64 / input_rate;

        // Audio captured before the recording started is not part of it
        let mut start_secs = info.start_secs;
        if start_secs < 0.0 {
            let skip = ((-start_secs * input_rate).ceil() as usize).min(frames.len());
            frames = &frames[skip..];
            start_secs += skip as f64 / input_rate;
        }

        if frames.is_empty() {
            return Ok(());
        }

        // A block held as maybe after a short gap is decided by this one:
        // where this one lands if the held one simply continues the audio
        if let Some(held) = track.held.take() {
            let expected = track.next_input_position() + held.frames.len() as f64 * track.ratio();
            let error_secs = (expected - start_secs * output_rate) / output_rate;
            if info.timed_by_capture && error_secs < -SHORT_GAP_SECONDS {
                track.held = Some(held);
                track.place_held_after_gap(&mut self.mix, output_rate)?;
                self.gaps_filled += 1;
            } else {
                // Its time was off: it continues the audio before it
                track.append(&mut self.mix, &held.frames)?;
            }
        }

        if !track.anchored {
            track.cursor = (start_secs * output_rate).round() as i64;
            track.anchored = true;
        } else {
            let ideal = start_secs * output_rate;
            let error_secs = (track.next_input_position() - ideal) / output_rate;

            if error_secs <= -JUMP_SECONDS {
                // The source sent nothing for a while: continue at the
                // right time after silence
                track.restart_after_gap(&mut self.mix, start_secs, output_rate)?;
                self.gaps_filled += 1;
            } else if info.timed_by_capture && error_secs < -SHORT_GAP_SECONDS {
                // Maybe a short gap, maybe a time off by a little more than
                // usual: the next block tells
                track.held = Some(HeldBlock {
                    start_secs,
                    frames: frames.to_vec(),
                });
                return Ok(());
            } else if error_secs > JUMP_SECONDS {
                // The source delivered more than the elapsed time: drop the
                // excess instead of stacking it on audio already placed
                let drop =
                    ((error_secs * output_rate / track.ratio()).round() as usize).min(frames.len());
                frames = &frames[drop..];
                self.overlap_frames += drop as u64;
            } else {
                track.update_drift(error_secs, block_secs)?;
            }
        }

        track.append(&mut self.mix, frames)
    }

    /// Returns mixed samples up to `until_secs`, filling silence where no
    /// source has audio. Later pushes before that point count as late.
    #[cfg(test)]
    pub fn drain_until(&mut self, until_secs: f64) -> Result<Vec<f32>, String> {
        Ok(self.drain_sources_until(until_secs)?.mix)
    }

    /// Like `drain_until`, with the microphone's and system audio's samples
    /// the mix was made of.
    pub fn drain_sources_until(&mut self, until_secs: f64) -> Result<Drained, String> {
        let output_rate = self.output_rate as f64;
        let until = (until_secs * output_rate).floor() as i64;
        let until = self.mix.end.map_or(until, |stop| until.min(stop));
        // More silence to fill than the recorder can have been away for:
        // write what came before and leave the empty time out
        let mut drained = Drained::default();
        if until - self.mix.written > (MAX_SPAN_SECONDS * output_rate) as i64 {
            let target = until - (RESUME_MARGIN_SECONDS * output_rate) as i64;
            // Never past `until` (the stop, when finishing)
            drained = self.skip_to(target, Some(until))?;
        }
        for track in self.tracks.iter_mut().flatten() {
            // No later block came to decide a held one before the writer
            // would pass where it continues: its own time says after a gap
            if track.held.is_some()
                && track.next_input_position() < until as f64
                && track.place_held_after_gap(&mut self.mix, output_rate)?
            {
                self.gaps_filled += 1;
            }
            // A source that went quiet still holds its last few milliseconds
            // in `pending` and the resampler. Flush it as soon as the writer
            // would reach its first sample not yet produced, or that audio
            // turns into silence and then arrives late
            if track.dirty && track.cursor < until {
                track.flush(&mut self.mix)?;
            }
        }
        drained.append(self.mix.take_until(until));
        Ok(drained)
    }

    /// Flushes every source and returns the rest of the recording, up to
    /// exactly `stop_secs`.
    pub fn finish(&mut self, stop_secs: f64) -> Result<Vec<f32>, String> {
        Ok(self.finish_sources(stop_secs)?.mix)
    }

    /// Like `finish`, with the microphone's and system audio's samples.
    pub fn finish_sources(&mut self, stop_secs: f64) -> Result<Drained, String> {
        let output_rate = self.output_rate as f64;
        self.end_at(stop_secs);
        for track in self.tracks.iter_mut().flatten() {
            if track.place_held_after_gap(&mut self.mix, output_rate)? {
                self.gaps_filled += 1;
            }
            if track.dirty {
                track.flush(&mut self.mix)?;
            }
        }
        self.drain_sources_until(stop_secs)
    }
}

/// Leaves normal levels untouched and bends peaks smoothly toward 1.0.
fn soft_limit(sample: f32) -> f32 {
    let magnitude = sample.abs();
    if magnitude <= LIMITER_KNEE {
        return sample;
    }
    let headroom = 1.0 - LIMITER_KNEE;
    sample.signum() * (LIMITER_KNEE + headroom * ((magnitude - LIMITER_KNEE) / headroom).tanh())
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 16_000;

    fn info(input: MixInput, start_secs: f64, sample_rate: u32, channels: u16) -> BlockInfo {
        BlockInfo {
            input,
            generation: 0,
            start_secs,
            timed_by_capture: true,
            sample_rate,
            channels,
        }
    }

    /// Pushes `secs` of a constant level as 10 ms blocks starting at `from`.
    fn push_constant(
        timeline: &mut Timeline,
        input: MixInput,
        from: f64,
        secs: f64,
        rate: u32,
        channels: u16,
        level: f32,
    ) {
        let frames = (rate / 100) as usize;
        let blocks = (secs * 100.0).round() as usize;
        for i in 0..blocks {
            let block = vec![level; frames * channels as usize];
            let start = from + i as f64 * 0.01;
            timeline
                .push(info(input, start, rate, channels), &block)
                .unwrap();
        }
    }

    fn mean(samples: &[f32]) -> f32 {
        samples.iter().sum::<f32>() / samples.len() as f32
    }

    #[test]
    fn converts_stereo_48k_to_mono_16k_at_full_length() {
        let mut timeline = Timeline::new(RATE);
        push_constant(
            &mut timeline,
            MixInput::Microphone,
            0.0,
            1.0,
            48_000,
            2,
            0.4,
        );
        let out = timeline.finish(1.0).unwrap();
        assert_eq!(out.len(), 16_000);
        // Away from the edges the level comes through unchanged
        assert!((mean(&out[1_000..15_000]) - 0.4).abs() < 0.005);
        // Nothing at the start counts as lost audio
        assert_eq!(timeline.stats().late_samples, 0);
    }

    #[test]
    fn flushes_a_quiet_source_before_writing_past_it() {
        let mut timeline = Timeline::new(RATE);
        push_constant(&mut timeline, MixInput::Output(0), 0.0, 0.2, RATE, 1, 0.5);
        // A last 5 ms block leaves half a chunk waiting
        timeline
            .push(info(MixInput::Output(0), 0.2, RATE, 1), &[0.5; 80])
            .unwrap();
        // Loopback goes quiet. The writer first stops inside the audio that
        // is still buffered (between the last produced sample and the next
        // input position), then moves on well past it
        let track = timeline.tracks[1].as_ref().unwrap();
        let until = 0.2 * RATE as f64;
        assert!((track.cursor as f64) < until && track.next_input_position() > until);
        let mut out = timeline.drain_until(0.2).unwrap();
        out.extend(timeline.drain_until(1.0).unwrap());
        assert_eq!(out.len(), 16_000);
        assert!((mean(&out[3_100..3_250]) - 0.5).abs() < 0.02);
        // Sound resumes later without anything counted as late
        push_constant(&mut timeline, MixInput::Output(0), 1.2, 0.1, RATE, 1, 0.5);
        timeline.finish(1.5).unwrap();
        assert_eq!(timeline.stats().late_samples, 0);
    }

    /// Output index of the loudest sample for an impulse at 0.1 s.
    fn impulse_peak(rate: u32, channels: u16) -> usize {
        let mut timeline = Timeline::new(RATE);
        let frames = (rate / 100) as usize;
        let impulse_frame = (rate / 10) as usize;
        for i in 0..30 {
            let mut block = vec![0.0; frames * channels as usize];
            let first = i * frames;
            if (first..first + frames).contains(&impulse_frame) {
                let at = (impulse_frame - first) * channels as usize;
                block[at..at + channels as usize].fill(1.0);
            }
            timeline
                .push(
                    info(MixInput::Microphone, i as f64 * 0.01, rate, channels),
                    &block,
                )
                .unwrap();
        }
        let out = timeline.finish(0.3).unwrap();
        (0..out.len())
            .max_by(|&a, &b| out[a].abs().total_cmp(&out[b].abs()))
            .unwrap()
    }

    #[test]
    fn keeps_an_impulse_at_its_capture_time() {
        assert!(impulse_peak(RATE, 1).abs_diff(1_600) <= 1);
        assert!(impulse_peak(48_000, 2).abs_diff(1_600) <= 1);
    }

    #[test]
    fn places_sources_by_capture_time() {
        let mut timeline = Timeline::new(RATE);
        push_constant(&mut timeline, MixInput::Microphone, 0.0, 1.0, RATE, 1, 0.1);
        // System audio starts half a second in, as WASAPI loopback does
        push_constant(&mut timeline, MixInput::Output(0), 0.5, 0.5, 48_000, 2, 0.2);
        let out = timeline.finish(1.0).unwrap();
        assert!((mean(&out[1_000..7_500]) - 0.1).abs() < 0.005);
        assert!((mean(&out[8_500..15_000]) - 0.3).abs() < 0.005);
    }

    #[test]
    fn fills_gaps_with_silence() {
        let mut timeline = Timeline::new(RATE);
        push_constant(&mut timeline, MixInput::Output(0), 0.0, 0.2, RATE, 1, 0.5);
        push_constant(&mut timeline, MixInput::Output(0), 0.6, 0.2, RATE, 1, 0.5);
        let out = timeline.finish(1.0).unwrap();
        assert_eq!(out.len(), 16_000);
        assert!(mean(&out[4_000..9_000]).abs() < 1e-4);
        assert!((mean(&out[10_500..12_000]) - 0.5).abs() < 0.01);
        assert_eq!(timeline.stats().gaps_filled, 1);
    }

    /// Pushes `secs` of a sine wave as 10 ms blocks starting at `from`.
    fn push_sine(
        timeline: &mut Timeline,
        input: MixInput,
        generation: u32,
        (from, secs): (f64, f64),
        (rate, channels): (u32, u16),
        (frequency, level): (f32, f32),
    ) {
        let frames = (rate / 100) as usize;
        let blocks = (secs * 100.0).round() as usize;
        for i in 0..blocks {
            let first = (from * rate as f64).round() as usize + i * frames;
            let block: Vec<f32> = (0..frames)
                .flat_map(|f| {
                    let t = (first + f) as f32 / rate as f32;
                    let v = level * (2.0 * std::f32::consts::PI * frequency * t).sin();
                    std::iter::repeat(v).take(channels as usize)
                })
                .collect();
            let start = from + i as f64 * 0.01;
            let mut block_info = info(input, start, rate, channels);
            block_info.generation = generation;
            timeline.push(block_info, &block).unwrap();
        }
    }

    #[test]
    fn keeps_the_microphone_and_the_system_audio_apart() {
        // The microphone and two outputs (different rates) all sound at once,
        // loud enough together for the limiter to bend some peaks
        let sources = [
            (MixInput::Microphone, (RATE, 1), (220.0, 0.5)),
            (MixInput::Output(0), (48_000, 2), (330.0, 0.35)),
            (MixInput::Output(1), (44_100, 1), (550.0, 0.3)),
        ];
        let mut together = Timeline::new(RATE);
        let mut alone = Vec::new();
        for &(input, format, tone) in &sources {
            push_sine(&mut together, input, 0, (0.0, 1.0), format, tone);
            let mut timeline = Timeline::new(RATE);
            push_sine(&mut timeline, input, 0, (0.0, 1.0), format, tone);
            alone.push(timeline.finish(1.0).unwrap());
        }
        let drained = together.finish_sources(1.0).unwrap();
        assert_eq!(drained.mix.len(), 16_000);
        assert_eq!(drained.microphone.len(), 16_000);
        assert_eq!(drained.system.len(), 16_000);

        let mut limited = 0;
        for i in 0..16_000 {
            // Each part is its sources resampled on their own, summed
            assert!((drained.microphone[i] - alone[0][i]).abs() < 1e-6);
            assert!((drained.system[i] - (alone[1][i] + alone[2][i])).abs() < 1e-6);
            // The mix is what one shared sum gave (only the order of the f32
            // additions differs)
            let old = soft_limit(alone[0][i] + alone[1][i] + alone[2][i]);
            assert!((drained.mix[i] - old).abs() < 1e-5, "sample {}", i);
            assert_eq!(
                drained.mix[i],
                soft_limit(drained.microphone[i] + drained.system[i])
            );
            limited += usize::from((alone[0][i] + alone[1][i] + alone[2][i]).abs() > LIMITER_KNEE);
        }
        assert!(
            limited > 100,
            "the limiter was exercised ({} samples)",
            limited
        );
    }

    #[test]
    fn a_rebuilt_source_flushes_into_its_own_part() {
        for (input, own_is_mic) in [(MixInput::Output(0), false), (MixInput::Microphone, true)] {
            let mut timeline = Timeline::new(RATE);
            push_constant(&mut timeline, input, 0.0, 0.2, RATE, 1, 0.5);
            // A last 5 ms block leaves half a chunk and the resampler's delay
            // waiting; then the stream is rebuilt at another rate, which
            // flushes the old track
            timeline
                .push(info(input, 0.2, RATE, 1), &[0.5; 80])
                .unwrap();
            let mut rebuilt = info(input, 0.5, 48_000, 2);
            rebuilt.generation = 1;
            timeline.push(rebuilt, &vec![0.0; 960]).unwrap();
            let drained = timeline.finish_sources(0.6).unwrap();
            let (own, other) = if own_is_mic {
                (&drained.microphone, &drained.system)
            } else {
                (&drained.system, &drained.microphone)
            };
            // The flushed tail (up to 0.205 s) is in its own part only
            assert!((mean(&own[3_150..3_270]) - 0.5).abs() < 0.02, "{:?}", input);
            assert!(other.iter().all(|&v| v == 0.0), "{:?}", input);
        }
    }

    #[test]
    fn pads_to_stop_time_when_nothing_arrives() {
        let mut timeline = Timeline::new(RATE);
        let out = timeline.finish(2.0).unwrap();
        assert_eq!(out, vec![0.0; 32_000]);
    }

    #[test]
    fn drops_audio_captured_before_start() {
        let mut timeline = Timeline::new(RATE);
        push_constant(
            &mut timeline,
            MixInput::Microphone,
            -0.05,
            0.1,
            RATE,
            1,
            0.3,
        );
        let out = timeline.finish(0.05).unwrap();
        assert_eq!(out.len(), 800);
        assert!((mean(&out[100..700]) - 0.3).abs() < 0.01);
    }

    #[test]
    fn counts_blocks_that_arrive_after_their_time_was_written() {
        let mut timeline = Timeline::new(RATE);
        assert_eq!(timeline.drain_until(1.0).unwrap().len(), 16_000);
        push_constant(&mut timeline, MixInput::Microphone, 0.5, 0.1, RATE, 1, 0.3);
        assert!(timeline.stats().late_samples > 0);
    }

    #[test]
    fn ignores_blocks_from_a_replaced_stream() {
        let mut timeline = Timeline::new(RATE);
        let mut new_stream = info(MixInput::Output(0), 0.0, RATE, 1);
        new_stream.generation = 1;
        timeline.push(new_stream, &[0.5; 160]).unwrap();
        timeline
            .push(info(MixInput::Output(0), 0.0, RATE, 1), &[0.9; 16_000])
            .unwrap();
        let out = timeline.finish(1.0).unwrap();
        assert!(out.iter().all(|&s| s < 0.6));
    }

    #[test]
    fn sums_the_microphone_and_several_outputs() {
        let mut timeline = Timeline::new(RATE);
        push_constant(&mut timeline, MixInput::Microphone, 0.0, 1.0, RATE, 1, 0.1);
        push_constant(&mut timeline, MixInput::Output(0), 0.0, 1.0, 48_000, 2, 0.2);
        // A second output (say the headphones a call app picked) plays only
        // in the second half
        push_constant(&mut timeline, MixInput::Output(3), 0.5, 0.5, 44_100, 2, 0.3);
        let out = timeline.finish(1.0).unwrap();
        assert_eq!(out.len(), 16_000);
        assert!((mean(&out[1_000..7_500]) - 0.3).abs() < 0.005);
        assert!((mean(&out[8_500..15_000]) - 0.6).abs() < 0.005);
    }

    #[test]
    fn a_silent_or_missing_output_changes_nothing_else() {
        let mut alone = Timeline::new(RATE);
        push_constant(&mut alone, MixInput::Microphone, 0.0, 1.0, RATE, 1, 0.25);
        let alone = alone.finish(1.0).unwrap();

        let mut with_outputs = Timeline::new(RATE);
        push_constant(
            &mut with_outputs,
            MixInput::Microphone,
            0.0,
            1.0,
            RATE,
            1,
            0.25,
        );
        // One output sends digital silence, another sends a little and then
        // disappears for good
        push_constant(
            &mut with_outputs,
            MixInput::Output(0),
            0.0,
            1.0,
            48_000,
            2,
            0.0,
        );
        push_constant(
            &mut with_outputs,
            MixInput::Output(1),
            0.0,
            0.05,
            48_000,
            2,
            0.0,
        );
        // Writing goes on with the clock while Output(1) sends nothing
        let mut out = with_outputs.drain_until(0.9).unwrap();
        assert_eq!(out.len(), 14_400);
        out.extend(with_outputs.finish(1.0).unwrap());
        assert_eq!(alone, out);
    }

    #[test]
    fn a_reconnected_output_drops_only_its_own_old_blocks() {
        let mut timeline = Timeline::new(RATE);
        push_constant(&mut timeline, MixInput::Output(0), 0.0, 0.5, RATE, 1, 0.1);
        push_constant(&mut timeline, MixInput::Output(1), 0.0, 0.5, RATE, 1, 0.2);
        // Output(1) is reopened as generation 1; a late block from its old
        // stream must not mix in, while Output(0) carries on untouched
        let mut reopened = info(MixInput::Output(1), 0.5, RATE, 1);
        reopened.generation = 1;
        timeline.push(reopened, &[0.2; 8_000]).unwrap();
        timeline
            .push(info(MixInput::Output(1), 0.6, RATE, 1), &[0.9; 1_600])
            .unwrap();
        push_constant(&mut timeline, MixInput::Output(0), 0.5, 0.5, RATE, 1, 0.1);
        let out = timeline.finish(1.0).unwrap();
        assert!((mean(&out[1_000..7_000]) - 0.3).abs() < 0.005);
        assert!((mean(&out[9_000..15_000]) - 0.3).abs() < 0.005);
        assert!(out.iter().all(|&s| s < 0.35));
    }

    #[test]
    fn corrects_a_fast_device_clock() {
        // The device claims 16 kHz but really delivers 0.1 % more frames
        // per second, far worse than typical hardware
        let mut timeline = Timeline::new(RATE);
        let true_rate = 16_016.0;
        let mut delivered = 0usize;
        for i in 0..12_000 {
            let start = i as f64 * 0.01;
            let target = ((i + 1) as f64 * 0.01 * true_rate).floor() as usize;
            let block = vec![0.2; target - delivered];
            delivered = target;
            timeline
                .push(info(MixInput::Microphone, start, RATE, 1), &block)
                .unwrap();
        }
        let track = timeline.tracks[0].as_ref().unwrap();
        let error_secs = (track.next_input_position() - 120.0 * RATE as f64) / RATE as f64;
        // Uncorrected this would be 120 ms; the controller holds it near
        // drift / gain = 10 ms without ever jumping
        assert!(error_secs.abs() < 0.015, "error {error_secs}");
        assert_eq!(timeline.stats().gaps_filled, 0);
        assert_eq!(timeline.stats().overlap_frames, 0);
    }

    /// One block of a source: where its audio really starts, the time it
    /// is stamped with, and whether that time is the capture's.
    #[derive(Clone, Copy)]
    struct Stamped {
        at: f64,
        stamp: f64,
        timed_by_capture: bool,
    }

    /// 10 ms blocks really starting every 10 ms from `from` to `to`, stamped
    /// with their own time
    fn blocks(from: f64, to: f64, rate: u32) -> Vec<Stamped> {
        let frames_per_block = (rate / 100) as usize;
        let first = (from * rate as f64).round() as usize;
        let last = (to * rate as f64).round() as usize;
        (first..last)
            .step_by(frames_per_block)
            .map(|f| {
                let at = f as f64 / rate as f64;
                Stamped {
                    at,
                    stamp: at,
                    timed_by_capture: true,
                }
            })
            .collect()
    }

    /// Pushes the blocks: silence, with a full-scale frame at each impulse's
    /// real time.
    fn push_stamped(
        timeline: &mut Timeline,
        input: MixInput,
        (rate, channels): (u32, u16),
        blocks: &[Stamped],
        impulses: &[f64],
    ) {
        let frames = (rate / 100) as usize;
        for b in blocks {
            let first = (b.at * rate as f64).round() as usize;
            let mut data = vec![0.0; frames * channels as usize];
            for &t in impulses {
                let f = (t * rate as f64).round() as usize;
                if (first..first + frames).contains(&f) {
                    let at = (f - first) * channels as usize;
                    data[at..at + channels as usize].fill(0.9);
                }
            }
            let mut block_info = info(input, b.stamp, rate, channels);
            block_info.timed_by_capture = b.timed_by_capture;
            timeline.push(block_info, &data).unwrap();
        }
    }

    /// Output sample of the loudest peak in `samples`
    fn peak(samples: &[f32]) -> i64 {
        (0..samples.len())
            .max_by(|&a, &b| samples[a].abs().total_cmp(&samples[b].abs()))
            .unwrap() as i64
    }

    fn at_rate(t: f64) -> i64 {
        (t * RATE as f64).round() as i64
    }

    #[test]
    fn keeps_audio_in_place_across_short_and_long_gaps() {
        for gap in [0.04, 0.08, 0.15, 0.5] {
            for (input, format) in [
                (MixInput::Microphone, (RATE, 1)),
                (MixInput::Output(0), (48_000, 2)),
            ] {
                let resume = 1.0 + gap;
                let mut stamped = blocks(0.0, 1.0, format.0);
                stamped.extend(blocks(resume, resume + 1.5, format.0));
                // Just before the gap (in what the resampler holds back),
                // right after it, and well after it
                for t in [0.999, resume + 0.002, resume + 0.2, resume + 1.2] {
                    let mut timeline = Timeline::new(RATE);
                    push_stamped(&mut timeline, input, format, &stamped, &[t]);
                    let out = timeline.finish(resume + 1.5).unwrap();
                    assert_eq!(out.len() as i64, at_rate(resume + 1.5));
                    let error = peak(&out) - at_rate(t);
                    assert!(
                        error.abs() <= 1,
                        "gap {gap}, {input:?}, impulse at {t}: {error} samples off"
                    );
                    let stats = timeline.stats();
                    assert_eq!(
                        (stats.gaps_filled, stats.overlap_frames, stats.late_samples),
                        (1, 0, 0)
                    );
                }
            }
        }
    }

    /// Loopback as cpal times it: two blocks in a row get the same time, so
    /// one of each pair is 10 ms off (`early`: the second is stamped with the
    /// first's time; otherwise the first with the second's). `phase` shifts
    /// which blocks pair up.
    fn paired(stamped: &mut [Stamped], early: bool, phase: usize) {
        for (i, b) in stamped.iter_mut().enumerate() {
            let second = (i + phase) % 2 == 1;
            if early && second {
                b.stamp -= 0.01;
            } else if !early && !second {
                b.stamp += 0.01;
            }
        }
    }

    #[test]
    fn a_short_gap_between_blocks_paired_on_one_time() {
        let format = (48_000, 2);
        let resume = 1.04;
        for early in [true, false] {
            for phase in [0, 1] {
                let mut stamped = blocks(0.0, 1.0, format.0);
                let after = blocks(resume, resume + 1.5, format.0);
                paired(&mut stamped, early, 0);
                let mut after_paired = after.clone();
                paired(&mut after_paired, early, phase);
                stamped.extend(after_paired);
                for t in [0.5, resume + 0.002, resume + 0.2, resume + 1.2] {
                    let mut timeline = Timeline::new(RATE);
                    push_stamped(&mut timeline, MixInput::Output(0), format, &stamped, &[t]);
                    let out = timeline.finish(resume + 1.5).unwrap();
                    // Within the 10 ms the times themselves are off (plus a
                    // sample of rounding), never the 40 ms of the gap (the
                    // first block after it included)
                    let error = peak(&out) - at_rate(t);
                    assert!(
                        error.abs() <= 161,
                        "early {early}, phase {phase}, impulse at {t}: {error}"
                    );
                    let stats = timeline.stats();
                    assert_eq!(
                        (stats.gaps_filled, stats.overlap_frames, stats.late_samples),
                        (1, 0, 0),
                        "early {early}, phase {phase}"
                    );
                }
            }
        }
    }

    #[test]
    fn times_off_as_measured_neither_gap_nor_drop() {
        let format = (48_000, 2);
        let mut stamped = blocks(0.0, 3.0, format.0);
        paired(&mut stamped, true, 0);
        // One block stamped 27 ms late (seen), another 50 ms late
        stamped[100].stamp += 0.027;
        stamped[200].stamp += 0.05;
        for t in [1.005, 2.005, 2.5] {
            let mut timeline = Timeline::new(RATE);
            push_stamped(&mut timeline, MixInput::Output(0), format, &stamped, &[t]);
            let out = timeline.finish(3.0).unwrap();
            assert!((peak(&out) - at_rate(t)).abs() <= 160, "impulse at {t}");
            let stats = timeline.stats();
            assert_eq!(
                (stats.gaps_filled, stats.overlap_frames, stats.late_samples),
                (0, 0, 0)
            );
        }
    }

    #[test]
    fn a_late_callback_is_not_a_gap() {
        // The microphone's blocks are timed by their callback. One runs 30 ms
        // late and the next right after it, both stamped late; then they
        // catch up. No audio is missing, so nothing moves.
        let mut stamped = blocks(0.0, 2.0, RATE);
        for b in &mut stamped {
            b.timed_by_capture = false;
        }
        stamped[100].stamp += 0.03;
        stamped[101].stamp += 0.02;
        stamped[102].stamp += 0.01;
        for t in [1.005, 1.5] {
            let mut timeline = Timeline::new(RATE);
            push_stamped(
                &mut timeline,
                MixInput::Microphone,
                (RATE, 1),
                &stamped,
                &[t],
            );
            let out = timeline.finish(2.0).unwrap();
            assert!((peak(&out) - at_rate(t)).abs() <= 1, "impulse at {t}");
            assert_eq!(timeline.stats().gaps_filled, 0);
        }
    }

    #[test]
    fn a_short_gap_needs_two_blocks_timed_by_capture() {
        // After a real 40 ms gap the first block is timed by its capture, the
        // next by its callback: the gap can't be confirmed, so the audio
        // goes on where it left off (40 ms early) and nothing is lost
        let mut stamped = blocks(0.0, 1.0, RATE);
        let mut after = blocks(1.04, 2.0, RATE);
        for b in after.iter_mut().skip(1) {
            b.timed_by_capture = false;
        }
        stamped.extend(after);
        let mut timeline = Timeline::new(RATE);
        push_stamped(
            &mut timeline,
            MixInput::Output(0),
            (RATE, 1),
            &stamped,
            &[1.045],
        );
        let out = timeline.finish(2.0).unwrap();
        assert!((peak(&out) - at_rate(1.005)).abs() <= 1);
        assert_eq!(timeline.stats().gaps_filled, 0);
    }

    #[test]
    fn a_held_block_is_never_lost() {
        let format = (RATE, 1);
        // Audio, a 40 ms gap, then one block and nothing more
        let mut stamped = blocks(0.0, 1.0, RATE);
        stamped.extend(blocks(1.04, 1.05, RATE));
        let impulse = 1.045;
        let place = |timeline: &mut Timeline| {
            push_stamped(timeline, MixInput::Output(0), format, &stamped, &[impulse]);
        };
        // The writer catches up with it
        let mut timeline = Timeline::new(RATE);
        place(&mut timeline);
        let mut out = timeline.drain_until(1.5).unwrap();
        out.extend(timeline.finish(2.0).unwrap());
        assert!((peak(&out) - at_rate(impulse)).abs() <= 1, "drain");
        // The recording stops
        let mut timeline = Timeline::new(RATE);
        place(&mut timeline);
        let out = timeline.finish(1.2).unwrap();
        assert!((peak(&out) - at_rate(impulse)).abs() <= 1, "finish");
        // The stream is reopened
        let mut timeline = Timeline::new(RATE);
        place(&mut timeline);
        let mut reopened = info(MixInput::Output(0), 1.5, RATE, 1);
        reopened.generation = 1;
        timeline.push(reopened, &[0.0; 160]).unwrap();
        let out = timeline.finish(2.0).unwrap();
        assert!((peak(&out) - at_rate(impulse)).abs() <= 1, "reopen");
        assert_eq!(timeline.stats().gaps_filled, 1);
    }

    /// Pushes 10 ms microphone blocks from `from` to `to` with impulses;
    /// returns whatever audio the pushes handed over
    fn push_span(timeline: &mut Timeline, from: f64, to: f64, impulses: &[f64]) -> Drained {
        let mut handed = Drained::default();
        let first = (from * RATE as f64).round() as usize;
        let last = (to * RATE as f64).round() as usize;
        for f in (first..last).step_by(160) {
            let mut data = vec![0.0; 160];
            for &t in impulses {
                let at = (t * RATE as f64).round() as usize;
                if (f..f + 160).contains(&at) {
                    data[at - f] = 0.9;
                }
            }
            let block = info(MixInput::Microphone, f as f64 / RATE as f64, RATE, 1);
            if let Some(earlier) = timeline.push(block, &data).unwrap() {
                handed.append(earlier);
            }
        }
        handed
    }

    fn peaks(samples: &[f32]) -> Vec<usize> {
        (0..samples.len()).filter(|&i| samples[i] > 0.5).collect()
    }

    /// What a source still held (the resampler's tail, up to a chunk) goes
    /// out with the audio before a long stop
    fn assert_len_with_tail(samples: &[f32], len: usize) {
        assert!(
            (len..=len + 160).contains(&samples.len()),
            "{} samples, expected {} and a tail",
            samples.len(),
            len
        );
    }

    fn buffered(timeline: &Timeline) -> usize {
        timeline.mix.microphone.len().max(timeline.mix.system.len())
    }

    #[test]
    fn a_long_stop_is_left_out_without_holding_it() {
        // 2 s, then (no writing in between: the computer slept) a block an
        // hour later
        let mut timeline = Timeline::new(RATE);
        let before = push_span(&mut timeline, 0.0, 2.0, &[1.5]);
        assert!(before.mix.is_empty());
        let earlier = push_span(&mut timeline, 3600.0, 3600.01, &[3600.005]);
        // What came before is handed over at once, and nothing of the hour
        // is held
        assert_len_with_tail(&earlier.mix, 32_000);
        assert_eq!(peaks(&earlier.mix), [24_000]);
        assert!(buffered(&timeline) < 2 * 16_000);
        let skipped = timeline.take_skipped();
        assert_eq!(skipped.len(), 1);
        assert!((skipped[0].0 - 2.0).abs() < 0.011 && skipped[0].1 == 3599.0);
        // The recording goes on a second before the block that woke it
        let rest = timeline.finish(3601.0).unwrap();
        assert_eq!(rest.len(), 32_000);
        assert_eq!(peaks(&rest), [16_080]);
        assert!(timeline.take_skipped().is_empty());
    }

    #[test]
    fn two_long_stops_in_a_row_hand_over_each_time() {
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 1.0, &[0.5]);
        let first = push_span(&mut timeline, 1000.0, 1000.5, &[1000.25]);
        assert_eq!(peaks(&first.mix), [8_000]);
        let second = push_span(&mut timeline, 2000.0, 2000.01, &[]);
        // From a second before 1000 s to where the audio ended
        assert_len_with_tail(&second.mix, 24_000);
        assert_eq!(peaks(&second.mix), [16_000 + 4_000]);
        assert!(buffered(&timeline) < 2 * 16_000);
        let skipped = timeline.take_skipped();
        assert_eq!(skipped.len(), 2);
        assert!((skipped[0].0 - 1.0).abs() < 0.011 && skipped[0].1 == 999.0);
        assert!((skipped[1].0 - 1000.5).abs() < 0.011 && skipped[1].1 == 1999.0);
    }

    #[test]
    fn audio_already_buffered_is_never_skipped() {
        // The writer has stood still while 29.9 s arrived; a block just past
        // the limit then comes: all of it is handed over, nothing is left out
        // and the timeline doesn't go back
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 29.9, &[10.0, 29.85]);
        let none = push_span(&mut timeline, 29.9, 29.95, &[]);
        assert!(none.mix.is_empty(), "within the limit: nothing handed over");
        let earlier = push_span(&mut timeline, 30.02, 30.03, &[]);
        assert_len_with_tail(&earlier.mix, (29.95 * 16_000.0) as usize);
        // Each impulse once, where it was (the drift control moves 30 s of
        // audio by a sample or two)
        for (from, impulse) in [(150_000, 160_000), (467_600, 477_600)] {
            let to = (from + 20_000).min(earlier.mix.len());
            let at = from as i64 + peak(&earlier.mix[from..to]);
            assert!((at - impulse).abs() <= 2, "{at} for {impulse}");
        }
        assert!(peaks(&earlier.mix).len() <= 4);
        assert!(timeline.take_skipped().is_empty());
        // The rest up to the stop: no sample twice, none left out
        let rest = timeline.finish(30.03).unwrap();
        assert_eq!(earlier.mix.len() + rest.len(), (30.03 * 16_000.0) as usize);
    }

    #[test]
    fn finishing_at_the_limit_ends_exactly_at_the_stop() {
        // 30 s never written (the last block ends right at the limit), then
        // a stop just past it: the old audio is handed over in one go, and
        // the sources' tails (up to 8 ms) don't carry it past the stop
        let mut timeline = Timeline::new(RATE);
        let none = push_span(&mut timeline, 0.0, 30.0, &[29.995]);
        assert!(none.mix.is_empty());
        let out = timeline.finish(30.005).unwrap();
        assert_eq!(out.len(), 480_080);
        let at = 470_000 + peak(&out[470_000..]);
        assert!(at.abs_diff(479_920) <= 2, "{at}");
        assert!(timeline.take_skipped().is_empty());
    }

    #[test]
    fn a_block_after_the_stop_keeps_the_file_at_the_stop() {
        // 30 s never written, the stop just past it, and during the short
        // wait at the stop a block captured after it: the old audio is
        // handed over, the sources' tails past the stop are not
        let mut timeline = Timeline::new(RATE);
        let none = push_span(&mut timeline, 0.0, 30.0, &[29.995]);
        assert!(none.mix.is_empty());
        timeline.end_at(30.005);
        let mut out = push_span(&mut timeline, 30.01, 30.02, &[30.015]).mix;
        assert!(buffered(&timeline) + out.len() <= 480_080);
        out.extend(timeline.finish(30.005).unwrap());
        assert_eq!(out.len(), 480_080);
        // The impulse before the stop, once (30 s of audio may have moved
        // by a sample or two)
        let found = peaks(&out);
        assert!(!found.is_empty() && found.iter().all(|at| at.abs_diff(479_920) <= 2));
        assert!(timeline.take_skipped().is_empty());
    }

    #[test]
    fn audio_buffered_past_the_stop_is_not_handed_over() {
        // The same, with a block that began before the stop and ends after
        // it already placed when the stop becomes known
        let mut timeline = Timeline::new(RATE);
        let none = push_span(&mut timeline, 0.0, 30.01, &[29.995, 30.0075]);
        assert!(none.mix.is_empty());
        timeline.end_at(30.005);
        let mut out = push_span(&mut timeline, 30.02, 30.03, &[]).mix;
        out.extend(timeline.finish(30.005).unwrap());
        assert_eq!(out.len(), 480_080);
        // The impulse before the stop is there, the one after it is not
        let found = peaks(&out);
        assert!(!found.is_empty() && found.iter().all(|at| at.abs_diff(479_920) <= 2));
        assert!(timeline.take_skipped().is_empty());
    }

    #[test]
    fn a_block_stamped_far_past_the_stop_takes_no_room() {
        // An hour after the stop: no room is made for the time up to it,
        // nothing is left out and the file ends at the stop
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 2.0, &[1.5]);
        timeline.end_at(2.005);
        let mut out = push_span(&mut timeline, 3602.0, 3602.01, &[3602.005]).mix;
        assert!(buffered(&timeline) <= 32_080, "{}", buffered(&timeline));
        out.extend(timeline.finish(2.005).unwrap());
        assert_eq!(out.len(), 32_080);
        assert_eq!(peaks(&out), [24_000]);
        assert!(timeline.take_skipped().is_empty());

        // The same when the recorder had stood still before the stop: the
        // empty time is left out as a stop without that block would
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 1.0, &[0.75]);
        let mut out = timeline.drain_until(0.5).unwrap();
        timeline.end_at(3600.0);
        out.extend(push_span(&mut timeline, 7200.0, 7200.01, &[7200.005]).mix);
        assert!(buffered(&timeline) < 2 * 16_000, "{}", buffered(&timeline));
        out.extend(timeline.finish(3600.0).unwrap());
        assert_len_with_tail(&out, 8_000 + 8_000 + 16_000);
        assert_eq!(peaks(&out), [12_000]);
        let skipped = timeline.take_skipped();
        assert_eq!(skipped.len(), 1);
        assert!((skipped[0].0 - 1.0).abs() < 0.011 && skipped[0].1 == 3599.0);
    }

    #[test]
    fn the_earliest_stop_holds() {
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 2.0, &[]);
        timeline.end_at(1.0);
        timeline.end_at(1.5);
        assert_eq!(timeline.finish(2.0).unwrap().len(), 16_000);
    }

    #[test]
    fn writing_far_ahead_leaves_the_empty_time_out() {
        // Stop right after waking, before any audio came
        let mut timeline = Timeline::new(RATE);
        push_span(&mut timeline, 0.0, 1.0, &[0.75]);
        let first = timeline.drain_until(0.5).unwrap();
        assert_eq!(first.len(), 8_000);
        let rest = timeline.finish(3600.0).unwrap();
        assert_len_with_tail(&rest, 8_000 + 16_000);
        assert_eq!(peaks(&rest), [4_000]);
        let skipped = timeline.take_skipped();
        assert_eq!(skipped.len(), 1);
        assert!((skipped[0].0 - 1.0).abs() < 0.011 && skipped[0].1 == 3599.0);
    }

    #[test]
    fn steady_writing_keeps_long_quiet_time() {
        // Loopback alone, idle for a minute, written every 20 ms as the
        // worker does: that time is kept
        let mut timeline = Timeline::new(RATE);
        let mut written = 0;
        for i in 1..=3_000 {
            written += timeline.drain_until(i as f64 * 0.02).unwrap().len();
        }
        assert_eq!(written, 60 * 16_000);
        assert!(timeline.take_skipped().is_empty());
    }

    #[test]
    fn a_held_block_goes_out_before_a_long_stop() {
        // A short gap's block waits for the next one; the next comes an
        // hour later
        let mut timeline = Timeline::new(RATE);
        let mut stamped = blocks(0.0, 1.0, RATE);
        stamped.extend(blocks(1.04, 1.05, RATE));
        push_stamped(
            &mut timeline,
            MixInput::Output(0),
            (RATE, 1),
            &stamped,
            &[1.045],
        );
        let earlier = timeline
            .push(info(MixInput::Output(0), 3600.0, RATE, 1), &[0.0; 160])
            .unwrap()
            .unwrap();
        assert_eq!(peaks(&earlier.mix), [at_rate(1.045) as usize]);
    }

    #[test]
    fn soft_limit_keeps_peaks_in_range() {
        assert_eq!(soft_limit(0.5), 0.5);
        assert!(soft_limit(1.6) < 1.0 && soft_limit(1.6) > LIMITER_KNEE);
        assert!(soft_limit(-1.6) > -1.0);
    }
}
