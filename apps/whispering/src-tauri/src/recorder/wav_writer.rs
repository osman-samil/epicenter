use log::{debug, info};
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::time::Instant;

/// Bytes in the header before the samples
const HEADER_BYTES: u64 = 44;

/// RIFF sizes are 32-bit: the largest data chunk a WAV file can describe.
/// At 16 kHz mono f32 that is about 18 hours.
const MAX_DATA_BYTES: u64 = u32::MAX as u64 - (HEADER_BYTES - 8);

const BITS_PER_SAMPLE: u16 = 32;

#[cfg(test)]
thread_local! {
    /// Makes the next header write fail, to test cleanup
    static FAIL_HEADER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Writes a 32-bit float WAV header with placeholder sizes. Returns the
/// positions of the RIFF and data size fields, updated as samples come in.
fn write_header(
    writer: &mut BufWriter<File>,
    sample_rate: u32,
    channels: u16,
) -> io::Result<(u64, u64)> {
    #[cfg(test)]
    if FAIL_HEADER.with(|fail| fail.replace(false)) {
        return Err(io::Error::new(io::ErrorKind::Other, "injected header failure"));
    }

    let bytes_per_sample = BITS_PER_SAMPLE / 8;

    // RIFF header
    writer.write_all(b"RIFF")?;
    let riff_chunk_size_pos = writer.stream_position()?;
    writer.write_all(&[0xFF, 0xFF, 0xFF, 0xFF])?; // Placeholder for file size - 8
    writer.write_all(b"WAVE")?;

    // fmt chunk
    writer.write_all(b"fmt ")?;
    writer.write_all(&16u32.to_le_bytes())?; // Subchunk1Size (16 for PCM)
    writer.write_all(&3u16.to_le_bytes())?; // AudioFormat (3 for IEEE Float)
    writer.write_all(&channels.to_le_bytes())?;
    writer.write_all(&sample_rate.to_le_bytes())?;
    let byte_rate = sample_rate * channels as u32 * bytes_per_sample as u32;
    writer.write_all(&byte_rate.to_le_bytes())?;
    let block_align = channels * bytes_per_sample;
    writer.write_all(&block_align.to_le_bytes())?;
    writer.write_all(&BITS_PER_SAMPLE.to_le_bytes())?;

    // data chunk
    writer.write_all(b"data")?;
    let data_chunk_size_pos = writer.stream_position()?;
    writer.write_all(&[0xFF, 0xFF, 0xFF, 0xFF])?; // Placeholder for data size

    writer.flush()?;
    Ok((riff_chunk_size_pos, data_chunk_size_pos))
}

/// WAV file writer that supports progressive writing with header updates
pub struct WavWriter {
    writer: BufWriter<File>,
    sample_rate: u32,
    channels: u16,
    bytes_per_sample: u16,
    data_chunk_size_pos: u64,
    riff_chunk_size_pos: u64,
    samples_written: u64,
    max_data_bytes: u64,
    last_header_update: Instant,
    file_path: PathBuf,
}

impl WavWriter {
    /// Create a new WAV file and write initial headers. Fails with
    /// `AlreadyExists` rather than touching a file that is already there.
    pub fn new(file_path: PathBuf, sample_rate: u32, channels: u16) -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file_path)?;
        let mut writer = BufWriter::new(file);

        let (riff_chunk_size_pos, data_chunk_size_pos) =
            match write_header(&mut writer, sample_rate, channels) {
                Ok(positions) => positions,
                Err(e) => {
                    // This call created the file, so it also removes it
                    // rather than leaving a broken one behind
                    drop(writer);
                    if let Err(remove_error) = std::fs::remove_file(&file_path) {
                        log::warn!("Failed to remove {:?}: {}", file_path, remove_error);
                    }
                    return Err(e);
                }
            };
        let bits_per_sample = BITS_PER_SAMPLE;

        info!(
            "Created WAV file at {:?}: {}Hz, {} channels, {}-bit float",
            file_path, sample_rate, channels, bits_per_sample
        );

        Ok(Self {
            writer,
            sample_rate,
            channels,
            bytes_per_sample: BITS_PER_SAMPLE / 8,
            data_chunk_size_pos,
            riff_chunk_size_pos,
            samples_written: 0,
            max_data_bytes: MAX_DATA_BYTES,
            last_header_update: Instant::now(),
            file_path,
        })
    }

    /// Write f32 samples to the WAV file. Past the WAV size limit nothing
    /// more is written and an error says so; the file stays valid.
    pub fn write_samples_f32(&mut self, samples: &[f32]) -> io::Result<()> {
        let bytes_per_sample = self.bytes_per_sample as u64;
        let room = (self.max_data_bytes - self.samples_written * bytes_per_sample) / bytes_per_sample;
        let fits = samples.len().min(room as usize);

        for sample in &samples[..fits] {
            self.writer.write_all(&sample.to_le_bytes())?;
        }
        self.samples_written += fits as u64;

        if fits < samples.len() {
            self.update_headers()?;
            return Err(io::Error::new(
                io::ErrorKind::Other,
                "WAV file size limit (4 GB) reached; later audio is not recorded",
            ));
        }

        // Update headers periodically (every second)
        if self.last_header_update.elapsed().as_secs() >= 1 {
            self.update_headers()?;
            self.last_header_update = Instant::now();
        }

        Ok(())
    }

    /// Update the WAV header size fields
    fn update_headers(&mut self) -> io::Result<()> {
        let current_pos = self.writer.stream_position()?;

        // Within u32 by construction: writes stop at `max_data_bytes`
        let data_size = self.samples_written * self.bytes_per_sample as u64;
        let riff_size = HEADER_BYTES - 8 + data_size;

        // Update RIFF chunk size
        self.writer.seek(SeekFrom::Start(self.riff_chunk_size_pos))?;
        self.writer.write_all(&(riff_size as u32).to_le_bytes())?;

        // Update data chunk size
        self.writer.seek(SeekFrom::Start(self.data_chunk_size_pos))?;
        self.writer.write_all(&(data_size as u32).to_le_bytes())?;

        // Seek back to end and flush
        self.writer.seek(SeekFrom::Start(current_pos))?;
        self.writer.flush()?;

        debug!(
            "Updated WAV headers: {} samples written ({:.2} seconds)",
            self.samples_written,
            self.get_duration_seconds()
        );

        Ok(())
    }

    /// Finalize the WAV file with correct headers
    pub fn finalize(&mut self) -> io::Result<()> {
        self.update_headers()?;
        self.writer.flush()?;

        info!(
            "Finalized WAV file {:?}: {} samples, {:.2} seconds",
            self.file_path,
            self.samples_written,
            self.get_duration_seconds()
        );

        Ok(())
    }

    /// Get the current duration in seconds
    pub fn get_duration_seconds(&self) -> f32 {
        self.samples_written as f32 / (self.sample_rate as f32 * self.channels as f32)
    }

    /// Get audio metadata
    pub fn get_metadata(&self) -> (u32, u16, f32) {
        (self.sample_rate, self.channels, self.get_duration_seconds())
    }
}

impl Drop for WavWriter {
    fn drop(&mut self) {
        // Ensure headers are updated when the writer is dropped
        if let Err(e) = self.finalize() {
            // Log error but don't panic in drop
            log::error!("Failed to finalize WAV file on drop: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "wav_writer_test_{}_{}.wav",
            name,
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        path
    }

    fn header_sizes(path: &PathBuf) -> (u32, u32, usize) {
        let bytes = std::fs::read(path).unwrap();
        let riff = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        let data = u32::from_le_bytes(bytes[40..44].try_into().unwrap());
        (riff, data, bytes.len())
    }

    #[test]
    fn leaves_an_existing_file_untouched() {
        let path = temp_path("existing");
        std::fs::write(&path, b"keep me").unwrap();
        let error = WavWriter::new(path.clone(), 16_000, 1).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&path).unwrap(), b"keep me");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn removes_its_own_file_when_the_header_fails() {
        let path = temp_path("header_failure");
        FAIL_HEADER.with(|fail| fail.set(true));
        assert!(WavWriter::new(path.clone(), 16_000, 1).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn writes_matching_header_sizes() {
        let path = temp_path("sizes");
        {
            let mut writer = WavWriter::new(path.clone(), 16_000, 1).unwrap();
            writer.write_samples_f32(&[0.25; 16_000]).unwrap();
            writer.finalize().unwrap();
            assert_eq!(writer.get_duration_seconds(), 1.0);
        }
        assert_eq!(header_sizes(&path), (36 + 64_000, 64_000, 44 + 64_000));
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn stops_at_the_size_limit_with_a_valid_header() {
        let path = temp_path("limit");
        {
            let mut writer = WavWriter::new(path.clone(), 16_000, 1).unwrap();
            writer.max_data_bytes = 40;
            writer.write_samples_f32(&[0.5; 6]).unwrap();
            assert!(writer.write_samples_f32(&[0.5; 6]).is_err());
            // Nothing more fits
            assert!(writer.write_samples_f32(&[0.5; 1]).is_err());
        }
        assert_eq!(header_sizes(&path), (36 + 40, 40, 44 + 40));
        std::fs::remove_file(&path).unwrap();
    }
}
