package br.com.nyxrooms.harness

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.io.ByteArrayOutputStream
import kotlin.math.sqrt

/**
 * Records 16 kHz mono PCM and cuts it into WAV chunks at natural pauses, so the server can
 * transcribe while the user is still talking. No length limit beyond [maxSeconds].
 *
 * Callbacks run on the recording thread.
 */
class VoiceStreamer(
    private val onChunk: (seq: Int, wav: ByteArray, final: Boolean) -> Unit,
    private val onLevel: (Float) -> Unit,
    /** Raw 16 kHz mono PCM16 frames, e.g. to feed an on-screen preview recognizer. */
    private val onPcm: ((ByteArray) -> Unit)? = null,
    private val maxSeconds: Int = MAX_SECONDS,
    /** In conversation mode, finish the utterance after sustained speech followed by a pause. */
    private val turnPauseMs: Int? = null,
    private val onReleased: (() -> Unit)? = null,
    /** Conversation mode: echo-cancelled source, so the user can talk over the app's own voice. */
    private val source: Int = MediaRecorder.AudioSource.VOICE_RECOGNITION,
    /** Called once, on the recording thread, when sustained speech is first detected. */
    private val onSpeech: (() -> Unit)? = null,
) {
    companion object {
        const val RATE = 16000
        private const val FRAME = RATE / 10 // 100 ms
        private const val MIN_CHUNK_S = 4.0
        private const val MAX_CHUNK_S = 25.0
        private const val PAUSE_MS = 450
        const val MAX_SECONDS = 15 * 60
    }

    @Volatile private var running = false
    @Volatile private var cancelled = false
    private var thread: Thread? = null
    @Volatile var elapsedMs = 0L
        private set
    @Volatile var heardSpeech = false
        private set

    val active get() = running

    /** While the app is talking, require louder and longer speech before treating it as the user's. */
    @Volatile var strict = false

    @SuppressLint("MissingPermission") // checked by the caller
    fun start() {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = AudioRecord(source, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, FRAME * 2 * 4))
        if (record.state != AudioRecord.STATE_INITIALIZED) { record.release(); error("Microfone indisponível.") }
        try {
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Microfone indisponível." }
        } catch (error: Exception) {
            record.release()
            throw error
        }
        if (source == MediaRecorder.AudioSource.VOICE_COMMUNICATION) {
            runCatching { if (android.media.audiofx.AcousticEchoCanceler.isAvailable()) android.media.audiofx.AcousticEchoCanceler.create(record.audioSessionId)?.enabled = true }
            runCatching { if (android.media.audiofx.NoiseSuppressor.isAvailable()) android.media.audiofx.NoiseSuppressor.create(record.audioSessionId)?.enabled = true }
        }
        running = true; cancelled = false; elapsedMs = 0; heardSpeech = false
        thread = Thread({ loop(record) }, "voice-stream").apply { start() }
    }

    /** Ends the recording; the remaining audio is delivered as the final chunk. */
    fun stop() { running = false }

    /** Ends without delivering anything else. */
    fun cancel() { cancelled = true; running = false }

    private fun loop(record: AudioRecord) {
        val frame = ShortArray(FRAME)
        val chunk = ByteArrayOutputStream()
        var seq = 0
        var silentMs = 0
        var voicedMs = 0
        var noiseFloor = if (turnPauseMs == null) 300.0 else 90.0
        try {
            while (running && elapsedMs < maxSeconds * 1000L) {
                val read = record.read(frame, 0, frame.size)
                if (read < 0) break
                if (read == 0) continue
                var sum = 0.0
                val bytes = ByteArray(read * 2)
                for (i in 0 until read) { val v = frame[i].toInt(); sum += v * v; bytes[2 * i] = (v and 0xff).toByte(); bytes[2 * i + 1] = ((v shr 8) and 0xff).toByte() }
                onPcm?.let { runCatching { it(bytes) } }
                val rms = sqrt(sum / read)
                // Adaptive noise floor: speech is clearly above the room's background.
                noiseFloor = if (rms < noiseFloor) noiseFloor * 0.9 + rms * 0.1 else noiseFloor * 0.995 + rms * 0.005
                val loud = strict && !heardSpeech
                val speaking = rms > when {
                    turnPauseMs == null -> maxOf(400.0, noiseFloor * 2.5)
                    loud -> maxOf(700.0, noiseFloor * 3.5)
                    else -> maxOf(120.0, noiseFloor * 2.2)
                }
                if (speaking) {
                    silentMs = 0
                    voicedMs += 100
                    val was = heardSpeech
                    heardSpeech = voicedMs >= if (turnPauseMs == null) 100 else if (loud) 500 else 300
                    if (heardSpeech && !was) onSpeech?.let { runCatching { it() } }
                } else silentMs += 100
                if (turnPauseMs != null && !heardSpeech && silentMs >= 500) {
                    voicedMs = 0
                    // Drop leading silence (and the app's own voice) so the utterance starts near the speech.
                    if (chunk.size() > RATE * 2 * 2) chunk.reset()
                }
                chunk.write(bytes)
                elapsedMs += read * 1000L / RATE
                onLevel((rms / 6000.0).toFloat().coerceIn(0f, 1f))
                val seconds = chunk.size() / (RATE * 2.0)
                if (turnPauseMs != null && heardSpeech && silentMs >= turnPauseMs) break
                if (turnPauseMs == null && ((seconds >= MIN_CHUNK_S && silentMs >= PAUSE_MS) || seconds >= MAX_CHUNK_S)) {
                    onChunk(seq++, wav(chunk.toByteArray()), false)
                    chunk.reset()
                }
            }
        } finally {
            runCatching { record.stop() }; record.release()
            running = false
            try {
                if (!cancelled) onChunk(seq, wav(chunk.toByteArray()), true)
            } finally {
                onReleased?.invoke()
            }
        }
    }

    private fun wav(pcm: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(44 + pcm.size)
        fun int(v: Int) { out.write(v and 0xff); out.write((v shr 8) and 0xff); out.write((v shr 16) and 0xff); out.write((v shr 24) and 0xff) }
        fun short(v: Int) { out.write(v and 0xff); out.write((v shr 8) and 0xff) }
        out.write("RIFF".toByteArray()); int(36 + pcm.size); out.write("WAVE".toByteArray())
        out.write("fmt ".toByteArray()); int(16); short(1); short(1); int(RATE); int(RATE * 2); short(2); short(16)
        out.write("data".toByteArray()); int(pcm.size); out.write(pcm)
        return out.toByteArray()
    }
}
