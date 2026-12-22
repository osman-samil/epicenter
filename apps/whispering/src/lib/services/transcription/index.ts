// Direct imports and re-exports from organized services

// Cloud transcription services
import { ElevenLabsTranscriptionServiceLive } from './cloud/elevenlabs';
import { GroqTranscriptionServiceLive } from './cloud/groq';
import { OpenaiTranscriptionServiceLive } from './cloud/openai';
// Local transcription services
import { MoonshineTranscriptionServiceLive } from './local/moonshine';
import { ParakeetTranscriptionServiceLive } from './local/parakeet';
import { WhisperCppTranscriptionServiceLive } from './local/whispercpp';

export {
	ElevenLabsTranscriptionServiceLive as elevenlabs,
	GroqTranscriptionServiceLive as groq,
	MoonshineTranscriptionServiceLive as moonshine,
	OpenaiTranscriptionServiceLive as openai,
	ParakeetTranscriptionServiceLive as parakeet,
	WhisperCppTranscriptionServiceLive as whispercpp,
};
