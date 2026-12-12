//! Sample-rate conversion and microphone + system audio mixing.
//!
//! Plain std code with no audio-backend types, so it can be unit tested on
//! its own. `system_audio.rs` connects it to cpal streams.

use std::collections::VecDeque;

/// How long microphone audio waits for matching system audio before the
/// missing part counts as silence. WASAPI loopback delivers nothing while no
/// app is playing sound, so without this the mix would stall during silence.
const SYSTEM_WAIT_SECONDS: f64 = 0.25;

/// How far system audio may run ahead of the microphone before its oldest
/// samples are dropped. Bounds the drift between the two device clocks.
const SYSTEM_BACKLOG_SECONDS: f64 = 0.5;

/// Converts interleaved frames at one rate into mono samples at another.
///
/// Each output sample is the average of the input it spans (a box filter).
/// For speech headed to a transcription service that keeps aliasing from
/// downsampling low enough without a resampling crate.
pub struct Resampler {
    channels: usize,
    /// Input samples per output sample
    step: f64,
    /// Input still needed to complete the current output sample
    remaining: f64,
    acc: f64,
}

impl Resampler {
    pub fn new(input_rate: u32, channels: u16, output_rate: u32) -> Self {
        let step = input_rate as f64 / output_rate as f64;
        Self {
            channels: channels.max(1) as usize,
            step,
            remaining: step,
            acc: 0.0,
        }
    }

    /// Converts interleaved frames and appends the mono result to `out`.
    pub fn process(&mut self, interleaved: &[f32], out: &mut VecDeque<f32>) {
        for frame in interleaved.chunks_exact(self.channels) {
            let mono = frame.iter().sum::<f32>() as f64 / self.channels as f64;
            let mut weight: f64 = 1.0;
            while weight > 1e-12 {
                let take = weight.min(self.remaining);
                self.acc += mono * take;
                self.remaining -= take;
                weight -= take;
                if self.remaining <= 1e-9 {
                    out.push_back((self.acc / self.step) as f32);
                    self.acc = 0.0;
                    self.remaining += self.step;
                }
            }
        }
    }

    pub fn reset(&mut self) {
        self.remaining = self.step;
        self.acc = 0.0;
    }
}

/// Which stream a buffer came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MixInput {
    Microphone,
    System,
}

struct Source {
    resampler: Resampler,
    queue: VecDeque<f32>,
}

impl Source {
    fn new(rate: u32, channels: u16, output_rate: u32) -> Self {
        Self {
            resampler: Resampler::new(rate, channels, output_rate),
            queue: VecDeque::new(),
        }
    }
}

/// Mixes system audio, and optionally a microphone, into one mono stream.
///
/// With a microphone, the microphone sets the timeline: system audio is added
/// on top as it arrives, and counts as silence once the microphone has waited
/// `SYSTEM_WAIT_SECONDS` for it. Without one, system audio is written as it
/// arrives, so stretches where nothing played are left out of the file.
pub struct SystemMixer {
    microphone: Option<Source>,
    system: Source,
    max_wait: usize,
    max_backlog: usize,
}

impl SystemMixer {
    /// `microphone` and `system` are each `(sample_rate, channels)`.
    pub fn new(output_rate: u32, microphone: Option<(u32, u16)>, system: (u32, u16)) -> Self {
        Self {
            microphone: microphone.map(|(rate, ch)| Source::new(rate, ch, output_rate)),
            system: Source::new(system.0, system.1, output_rate),
            max_wait: (output_rate as f64 * SYSTEM_WAIT_SECONDS) as usize,
            max_backlog: (output_rate as f64 * SYSTEM_BACKLOG_SECONDS) as usize,
        }
    }

    /// Adds a buffer from one stream and returns the samples ready to write.
    pub fn push(&mut self, input: MixInput, interleaved: &[f32]) -> Vec<f32> {
        let source = match input {
            MixInput::System => &mut self.system,
            MixInput::Microphone => match self.microphone.as_mut() {
                Some(source) => source,
                None => return Vec::new(),
            },
        };
        source.resampler.process(interleaved, &mut source.queue);
        self.drain()
    }

    /// Drops everything buffered, e.g. while not recording.
    pub fn reset(&mut self) {
        for source in self
            .microphone
            .iter_mut()
            .chain(std::iter::once(&mut self.system))
        {
            source.queue.clear();
            source.resampler.reset();
        }
    }

    fn drain(&mut self) -> Vec<f32> {
        let system = &mut self.system.queue;
        let Some(microphone) = self.microphone.as_mut() else {
            return system.drain(..).collect();
        };
        let microphone = &mut microphone.queue;

        let ready = microphone.len().min(system.len());
        let mut out: Vec<f32> = microphone
            .drain(..ready)
            .zip(system.drain(..ready))
            .map(|(m, s)| (m + s).clamp(-1.0, 1.0))
            .collect();

        // System audio is now empty if the microphone still has samples
        if microphone.len() > self.max_wait {
            out.extend(microphone.drain(..));
        }

        // The microphone is now empty if system audio still has samples
        if system.len() > self.max_backlog {
            let excess = system.len() - self.max_backlog;
            system.drain(..excess);
        }

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resample(input_rate: u32, channels: u16, output_rate: u32, input: &[f32]) -> Vec<f32> {
        let mut out = VecDeque::new();
        Resampler::new(input_rate, channels, output_rate).process(input, &mut out);
        out.into()
    }

    #[test]
    fn downsamples_stereo_48k_to_mono_16k() {
        let frames: Vec<f32> = (0..48_000).flat_map(|_| [0.5, 0.3]).collect();
        let out = resample(48_000, 2, 16_000, &frames);
        assert_eq!(out.len(), 16_000);
        assert!(out.iter().all(|s| (s - 0.4).abs() < 1e-6));
    }

    #[test]
    fn handles_non_integer_ratio_across_calls() {
        let mut resampler = Resampler::new(44_100, 1, 16_000);
        let mut out = VecDeque::new();
        for _ in 0..100 {
            resampler.process(&[0.25; 441], &mut out);
        }
        assert_eq!(out.len(), 16_000);
        assert!(out.iter().all(|s| (s - 0.25).abs() < 1e-5));
    }

    #[test]
    fn passes_matching_rate_through() {
        let input = [0.1, -0.2, 0.3, -0.4];
        assert_eq!(resample(16_000, 1, 16_000, &input), input.to_vec());
    }

    #[test]
    fn upsamples_by_repeating() {
        let out = resample(8_000, 1, 16_000, &[0.1, 0.2]);
        let expected = [0.1, 0.1, 0.2, 0.2];
        assert_eq!(out.len(), expected.len());
        assert!(out.iter().zip(expected).all(|(a, b)| (a - b).abs() < 1e-6));
    }

    #[test]
    fn mixes_aligned_sources() {
        let mut mixer = SystemMixer::new(16_000, Some((16_000, 1)), (16_000, 1));
        assert!(mixer.push(MixInput::Microphone, &[0.1; 160]).is_empty());
        let out = mixer.push(MixInput::System, &[0.2; 160]);
        assert_eq!(out.len(), 160);
        assert!(out.iter().all(|s| (s - 0.3).abs() < 1e-6));
    }

    #[test]
    fn treats_missing_system_audio_as_silence_after_waiting() {
        let mut mixer = SystemMixer::new(16_000, Some((16_000, 1)), (16_000, 1));
        // 0.2 s: still waiting for system audio
        assert!(mixer.push(MixInput::Microphone, &[0.1; 3_200]).is_empty());
        // 0.3 s total: past the 0.25 s wait, microphone goes out alone
        let out = mixer.push(MixInput::Microphone, &[0.1; 1_600]);
        assert_eq!(out.len(), 4_800);
        assert!(out.iter().all(|s| (s - 0.1).abs() < 1e-6));
    }

    #[test]
    fn drops_system_backlog_beyond_limit() {
        let mut mixer = SystemMixer::new(16_000, Some((16_000, 1)), (16_000, 1));
        assert!(mixer.push(MixInput::System, &[0.2; 16_000]).is_empty());
        // Only the newest 0.5 s of system audio is left to mix in
        let out = mixer.push(MixInput::Microphone, &[0.0; 16_000]);
        assert_eq!(out.len(), 16_000);
        assert!(out[..8_000].iter().all(|s| (s - 0.2).abs() < 1e-6));
        assert!(out[8_000..].iter().all(|&s| s == 0.0));
    }

    #[test]
    fn clamps_mixed_peaks() {
        let mut mixer = SystemMixer::new(16_000, Some((16_000, 1)), (16_000, 1));
        mixer.push(MixInput::Microphone, &[0.8; 10]);
        let out = mixer.push(MixInput::System, &[0.8; 10]);
        assert!(out.iter().all(|&s| s == 1.0));
    }

    #[test]
    fn system_only_writes_as_it_arrives() {
        let mut mixer = SystemMixer::new(16_000, None, (48_000, 2));
        let out = mixer.push(MixInput::System, &[0.5; 960]);
        assert_eq!(out.len(), 160);
    }

    #[test]
    fn reset_discards_buffered_audio() {
        let mut mixer = SystemMixer::new(16_000, Some((16_000, 1)), (16_000, 1));
        mixer.push(MixInput::Microphone, &[0.1; 100]);
        mixer.reset();
        assert!(mixer.push(MixInput::System, &[0.2; 100]).is_empty());
    }
}
