package com.luckynate.tricorder

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.log10
import kotlin.math.sqrt

// Continuous sound sensing from the two microphones.
//
// Each block of sound gives a level, and the delay between the two microphones
// gives a direction along the microphone axis. Blocks arrive about ten times a
// second. The page keeps the samples and reduces the error over time.
class SoundSensor(
    private val context: Context,
    private val onFrame: (levelDbfs: Double, bearingDegrees: Double, confidence: Double) -> Unit
) {
    private var record: AudioRecord? = null
    private var thread: Thread? = null

    @Volatile
    private var running = false

    private companion object {
        const val SAMPLE_RATE = 48000
        const val BLOCK_FRAMES = 4096
        // Plain distance between the phone's two microphones, in metres. The
        // true value differs by phone, so the angle is coarse by nature.
        const val MIC_SPACING_METRES = 0.10
        const val SPEED_OF_SOUND = 343.0
        const val MAX_LAG = 14
    }

    fun start() {
        if (running) return
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return
        }

        val minBytes = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_STEREO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBytes <= 0) return

        val size = maxOf(minBytes, BLOCK_FRAMES * 2 * 2)
        val recorder = open(size) ?: return
        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            return
        }

        record = recorder
        running = true

        thread = Thread {
            val buffer = ShortArray(BLOCK_FRAMES * 2)
            val left = DoubleArray(BLOCK_FRAMES)
            val right = DoubleArray(BLOCK_FRAMES)

            try {
                recorder.startRecording()
            } catch (_: Exception) {
                running = false
                return@Thread
            }

            while (running) {
                val read = try {
                    recorder.read(buffer, 0, buffer.size)
                } catch (_: Exception) {
                    -1
                }
                if (read <= 0) {
                    Thread.sleep(20)
                    continue
                }

                val frames = read / 2
                if (frames <= MAX_LAG) continue

                var energy = 0.0
                for (index in 0 until frames) {
                    val l = buffer[index * 2].toDouble()
                    val r = buffer[index * 2 + 1].toDouble()
                    left[index] = l
                    right[index] = r
                    energy += l * l + r * r
                }

                val level = 10.0 * log10((energy / (frames * 2)) / (32768.0 * 32768.0) + 1e-12)
                val (bearing, confidence) = direction(left, right, frames)
                try {
                    onFrame(level, bearing, confidence)
                } catch (_: Exception) {
                }
            }

            try {
                recorder.stop()
            } catch (_: Exception) {
            }
            recorder.release()
        }.also { it.name = "tricorder-sound" }

        thread?.start()
    }

    fun stop() {
        running = false
        thread?.join(300)
        thread = null
        record = null
    }

    private fun open(size: Int): AudioRecord? {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.UNPROCESSED,
            MediaRecorder.AudioSource.MIC
        )
        for (source in sources) {
            try {
                val recorder = AudioRecord(
                    source,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_STEREO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    size
                )
                if (recorder.state == AudioRecord.STATE_INITIALIZED) return recorder
                recorder.release()
            } catch (_: Exception) {
            }
        }
        return null
    }

    // Direction along the microphone axis from the delay between the two mics,
    // plus how sharp that delay was. The angle is the only real result here:
    // two microphones cannot tell the distance to a sound.
    private fun direction(left: DoubleArray, right: DoubleArray, frames: Int): Pair<Double, Double> {
        var bestLag = 0
        var bestScore = Double.NEGATIVE_INFINITY
        var total = 0.0

        for (lag in -MAX_LAG..MAX_LAG) {
            var sum = 0.0
            val start = maxOf(0, lag)
            val end = minOf(frames, frames + lag)
            var count = 0
            for (index in start until end) {
                val a = left[index]
                val b = right[index - lag]
                sum += a * b
                count += 1
            }
            if (count == 0) continue
            val score = abs(sum / count)
            total += score
            if (score > bestScore) {
                bestScore = score
                bestLag = lag
            }
        }

        if (!bestScore.isFinite() || bestScore <= 0.0) return Pair(0.0, 0.0)

        val delay = bestLag.toDouble() / SAMPLE_RATE
        val sine = (delay * SPEED_OF_SOUND / MIC_SPACING_METRES).coerceIn(-1.0, 1.0)
        val bearing = Math.toDegrees(asin(sine))

        // How much the winning delay stands above the average delay.
        val average = total / (2 * MAX_LAG + 1)
        val confidence = ((bestScore - average) / bestScore).coerceIn(0.0, 1.0)
        return Pair(bearing, confidence)
    }
}
