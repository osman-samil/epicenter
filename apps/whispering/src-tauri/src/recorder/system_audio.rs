//! Recording what the computer plays (WASAPI loopback), alone or mixed with a
//! microphone.
//!
//! cpal records an output device in loopback mode when an input stream is
//! built on it, which only the WASAPI host supports. These recordings show up
//! as extra entries in the device list, so the frontend needs no changes.

use crate::recorder::mix_core::{MixInput, SystemMixer};
use crate::recorder::wav_writer::WavWriter;
use cpal::traits::{DeviceTrait, HostTrait};
use cpal::{Device, SampleFormat, Stream, SupportedStreamConfig};
use log::{error, info};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Device entry that records only the default output (headphones or speakers)
pub const SYSTEM_AUDIO_DEVICE: &str = "Sistem sesi (varsayılan çıkış)";

/// Appended to a microphone's name for the entry that mixes it with system audio
pub const SYSTEM_AUDIO_MIX_SUFFIX: &str = " + sistem sesi";

/// Device entries to list after the real microphones.
pub fn extra_device_names(microphones: &[String]) -> Vec<String> {
    if !cfg!(target_os = "windows") {
        return Vec::new();
    }
    let mut names = vec![SYSTEM_AUDIO_DEVICE.to_string()];
    names.extend(
        microphones
            .iter()
            .map(|name| format!("{name}{SYSTEM_AUDIO_MIX_SUFFIX}")),
    );
    names
}

/// What a selected device name asks for, if it involves system audio.
pub enum SystemAudioRequest<'a> {
    SystemOnly,
    WithMicrophone(&'a str),
}

pub fn parse_device_name(name: &str) -> Option<SystemAudioRequest<'_>> {
    if name == SYSTEM_AUDIO_DEVICE {
        return Some(SystemAudioRequest::SystemOnly);
    }
    name.strip_suffix(SYSTEM_AUDIO_MIX_SUFFIX)
        .map(SystemAudioRequest::WithMicrophone)
}

/// Devices and formats for one system audio recording, chosen up front so
/// errors reach the frontend before the stream thread starts.
pub struct SystemCapturePlan {
    microphone: Option<(Device, SupportedStreamConfig)>,
    system: Device,
    system_config: SupportedStreamConfig,
    output_rate: u32,
}

impl SystemCapturePlan {
    /// Uses whichever output is the Windows default when recording starts.
    pub fn new(
        host: &cpal::Host,
        microphone: Option<(Device, SupportedStreamConfig)>,
        output_rate: u32,
    ) -> Result<Self, String> {
        let system = host
            .default_output_device()
            .ok_or_else(|| "No default output device to record system audio from".to_string())?;
        // Loopback has to use the output's own mix format
        let system_config = system
            .default_output_config()
            .map_err(|e| format!("Failed to read output device format: {}", e))?;

        info!(
            "System audio from '{}' ({} Hz, {} ch), microphone: {}",
            system.name().unwrap_or_default(),
            system_config.sample_rate().0,
            system_config.channels(),
            microphone
                .as_ref()
                .and_then(|(device, _)| device.name().ok())
                .unwrap_or_else(|| "none".to_string()),
        );

        Ok(Self {
            microphone,
            system,
            system_config,
            output_rate,
        })
    }

    /// The recording is written as mono at this rate.
    pub fn output_rate(&self) -> u32 {
        self.output_rate
    }

    /// Builds the streams; call on the thread that will own them.
    pub fn build_streams(
        self,
        is_recording: Arc<AtomicBool>,
        writer: Arc<Mutex<WavWriter>>,
    ) -> Result<Vec<Stream>, String> {
        let format = |config: &SupportedStreamConfig| (config.sample_rate().0, config.channels());
        let mixer = SystemMixer::new(
            self.output_rate,
            self.microphone.as_ref().map(|(_, config)| format(config)),
            format(&self.system_config),
        );
        let sink = MixSink {
            mixer: Arc::new(Mutex::new(mixer)),
            is_recording,
            writer,
        };

        let mut streams = Vec::new();
        if let Some((device, config)) = &self.microphone {
            streams.push(build_source_stream(
                device,
                config,
                MixInput::Microphone,
                sink.clone(),
            )?);
        }
        streams.push(build_source_stream(
            &self.system,
            &self.system_config,
            MixInput::System,
            sink,
        )?);
        Ok(streams)
    }
}

/// Shared by the stream callbacks: feeds the mixer and writes what it returns.
#[derive(Clone)]
struct MixSink {
    mixer: Arc<Mutex<SystemMixer>>,
    is_recording: Arc<AtomicBool>,
    writer: Arc<Mutex<WavWriter>>,
}

impl MixSink {
    fn push(&self, input: MixInput, samples: &[f32]) {
        let Ok(mut mixer) = self.mixer.lock() else {
            return;
        };
        if !self.is_recording.load(Ordering::Relaxed) {
            mixer.reset();
            return;
        }
        let mixed = mixer.push(input, samples);
        if mixed.is_empty() {
            return;
        }
        // Still holding the mixer lock, so both callbacks write in order
        if let Ok(mut writer) = self.writer.lock() {
            let _ = writer.write_samples_f32(&mixed);
        }
    }
}

fn build_source_stream(
    device: &Device,
    config: &SupportedStreamConfig,
    input: MixInput,
    sink: MixSink,
) -> Result<Stream, String> {
    let stream_config = config.config();
    let err_fn = move |err| error!("{:?} stream error: {}", input, err);

    let stream = match config.sample_format() {
        SampleFormat::F32 => device.build_input_stream(
            &stream_config,
            move |data: &[f32], _: &_| sink.push(input, data),
            err_fn,
            None,
        ),
        SampleFormat::I16 => {
            let mut buffer = Vec::new();
            device.build_input_stream(
                &stream_config,
                move |data: &[i16], _: &_| {
                    buffer.clear();
                    buffer.extend(data.iter().map(|&s| s as f32 / 32768.0));
                    sink.push(input, &buffer);
                },
                err_fn,
                None,
            )
        }
        SampleFormat::U16 => {
            let mut buffer = Vec::new();
            device.build_input_stream(
                &stream_config,
                move |data: &[u16], _: &_| {
                    buffer.clear();
                    buffer.extend(data.iter().map(|&s| (s as f32 - 32768.0) / 32768.0));
                    sink.push(input, &buffer);
                },
                err_fn,
                None,
            )
        }
        other => {
            return Err(format!(
                "Unsupported {:?} sample format: {:?}",
                input, other
            ))
        }
    };

    stream.map_err(|e| format!("Failed to build {:?} stream: {}", input, e))
}
