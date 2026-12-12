//! Device list entries for recording what the computer plays.
//!
//! The frontend only knows device names, so system audio shows up as extra
//! names next to the microphones. They round-trip through
//! `enumerate_recording_devices` and `init_recording_session` and are turned
//! into a `CaptureSpec` here; `engine.rs` does the capturing.

use crate::recorder::engine::CaptureSpec;

/// Device entry that records only system audio: every active output
pub const SYSTEM_AUDIO_DEVICE: &str = "Sistem sesi (tüm çıkışlar)";

/// What the first system audio build called that entry; selections saved
/// then keep working
const LEGACY_SYSTEM_AUDIO_DEVICE: &str = "Sistem sesi (varsayılan çıkış)";

/// Appended to a microphone's name for the entry that mixes it with system audio
pub const SYSTEM_AUDIO_MIX_SUFFIX: &str = " + sistem sesi";

/// Device entries to list after the real microphones. Loopback capture is
/// only available through WASAPI, so other platforms get none.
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

/// What a selected device name records. Plain names (including "default")
/// are microphones.
pub fn capture_spec(device_name: &str, output_rate: u32) -> CaptureSpec {
    let (microphone, system_audio) = if device_name == SYSTEM_AUDIO_DEVICE
        || device_name == LEGACY_SYSTEM_AUDIO_DEVICE
    {
        (None, true)
    } else if let Some(microphone) = device_name.strip_suffix(SYSTEM_AUDIO_MIX_SUFFIX) {
        (Some(microphone.to_string()), true)
    } else {
        (Some(device_name.to_string()), false)
    };
    CaptureSpec {
        microphone,
        system_audio,
        output_rate,
        speech_model: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sources(device_name: &str) -> (Option<String>, bool) {
        let spec = capture_spec(device_name, 16_000);
        assert_eq!(spec.output_rate, 16_000);
        (spec.microphone, spec.system_audio)
    }

    #[test]
    fn plain_names_are_microphones() {
        assert_eq!(
            sources("Mikrofon Dizisi (Senary Audio)"),
            (Some("Mikrofon Dizisi (Senary Audio)".to_string()), false)
        );
        assert_eq!(sources("default"), (Some("default".to_string()), false));
    }

    /// Names saved in settings by the first system audio build must keep
    /// meaning the same thing, so these are literals, not the constants.
    #[test]
    fn names_saved_by_the_previous_build_still_resolve() {
        assert_eq!(sources("Sistem sesi (varsayılan çıkış)"), (None, true));
        assert_eq!(
            sources("Mikrofon Dizisi (Senary Audio) + sistem sesi"),
            (Some("Mikrofon Dizisi (Senary Audio)".to_string()), true)
        );
        assert_eq!(
            sources("default + sistem sesi"),
            (Some("default".to_string()), true)
        );
    }

    #[test]
    fn listed_entries_round_trip() {
        let microphones = vec![
            "Mikrofon Dizisi (Senary Audio)".to_string(),
            "Kulaklık (WH-1000XM6)".to_string(),
        ];
        let extra = extra_device_names(&microphones);
        if !cfg!(target_os = "windows") {
            assert!(extra.is_empty());
            return;
        }
        assert_eq!(
            extra,
            vec![
                "Sistem sesi (tüm çıkışlar)",
                "Mikrofon Dizisi (Senary Audio) + sistem sesi",
                "Kulaklık (WH-1000XM6) + sistem sesi",
            ]
        );
        assert_eq!(sources(&extra[0]), (None, true));
        for (name, microphone) in extra[1..].iter().zip(&microphones) {
            assert_eq!(sources(name), (Some(microphone.clone()), true));
        }
    }
}
