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

    @SuppressLint("MissingPermission") // checked by the caller
    fun start() {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, FRAME * 2 * 4))
        if (record.state != AudioRecord.STATE_INITIALIZED) { record.release(); error("Microfone indisponível.") }
        record.startRecording()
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
        var noiseFloor = 300.0
        try {
            while (running && elapsedMs < maxSeconds * 1000L) {
                val read = record.read(frame, 0, frame.size)
                if (read <= 0) continue
                var sum = 0.0
                val bytes = ByteArray(read * 2)
                for (i in 0 until read) { val v = frame[i].toInt(); sum += v * v; bytes[2 * i] = (v and 0xff).toByte(); bytes[2 * i + 1] = ((v shr 8) and 0xff).toByte() }
                chunk.write(bytes)
                onPcm?.let { runCatching { it(bytes) } }
                val rms = sqrt(sum / read)
                // Adaptive noise floor: speech is clearly above the room's background.
                noiseFloor = if (rms < noiseFloor) noiseFloor * 0.9 + rms * 0.1 else noiseFloor * 0.995 + rms * 0.005
                val speaking = rms > maxOf(400.0, noiseFloor * 2.5)
                if (speaking) { silentMs = 0; heardSpeech = true } else silentMs += 100
                elapsedMs += read * 1000L / RATE
                onLevel((rms / 6000.0).toFloat().coerceIn(0f, 1f))
                val seconds = chunk.size() / (RATE * 2.0)
                if ((seconds >= MIN_CHUNK_S && silentMs >= PAUSE_MS) || seconds >= MAX_CHUNK_S) {
                    onChunk(seq++, wav(chunk.toByteArray()), false)
                    chunk.reset()
                }
            }
        } finally {
            runCatching { record.stop() }; record.release()
            running = false
            if (!cancelled) onChunk(seq, wav(chunk.toByteArray()), true)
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
