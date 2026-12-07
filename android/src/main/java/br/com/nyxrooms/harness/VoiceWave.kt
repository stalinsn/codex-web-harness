package br.com.nyxrooms.harness

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.SweepGradient
import android.view.View
import kotlin.math.min
import kotlin.math.sin

/**
 * Glowing orb for the voice conversation: follows the mic while listening, pulses while
 * the app talks, and shows a turning ring while the agent thinks or works.
 */
class VoiceWave(context: Context, private val color: Int, private val accent: Int = 0xff7f9cff.toInt()) : View(context) {
    enum class Mode { IDLE, LISTENING, THINKING, SPEAKING }

    var mode = Mode.IDLE
        set(value) { field = value; invalidate() }
    private var level = 0f
    private var smooth = 0f
    private val glow = Paint(Paint.ANTI_ALIAS_FLAG)
    private val core = Paint(Paint.ANTI_ALIAS_FLAG)
    private val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private val arc = RectF()
    private val start = System.currentTimeMillis()

    fun level(value: Float) { level = value.coerceIn(0f, 1f) }

    private fun alpha(c: Int, a: Int) = (c and 0x00ffffff) or (a shl 24)

    override fun onDraw(canvas: Canvas) {
        val t = (System.currentTimeMillis() - start) / 1000f
        val cx = width / 2f; val cy = height / 2f
        val base = min(width, height) * 0.26f
        val target = when (mode) {
            Mode.LISTENING -> (level * 2.6f).coerceAtMost(1f)
            Mode.SPEAKING -> 0.35f + 0.25f * ((sin(t * 7f) + sin(t * 4.3f)) / 2f + 0.5f)
            Mode.THINKING -> 0.12f + 0.06f * sin(t * 2.2f)
            Mode.IDLE -> 0.05f * sin(t * 1.4f) + 0.05f
        }
        smooth += (target - smooth) * 0.22f
        val r = base * (1f + smooth * 0.32f)

        // Soft halo.
        val halo = r * (1.55f + smooth * 0.4f)
        glow.shader = RadialGradient(cx, cy, halo, intArrayOf(alpha(color, if (mode == Mode.IDLE) 60 else 110), alpha(color, 0)), null, Shader.TileMode.CLAMP)
        canvas.drawCircle(cx, cy, halo, glow)

        // Core sphere with a light top-left highlight.
        core.shader = RadialGradient(cx - r * 0.35f, cy - r * 0.4f, r * 1.5f,
            intArrayOf(0xffeef1ff.toInt(), color, accent, alpha(accent, 255)), floatArrayOf(0f, 0.35f, 0.85f, 1f), Shader.TileMode.CLAMP)
        core.alpha = if (mode == Mode.IDLE) 170 else 255
        canvas.drawCircle(cx, cy, r, core)

        when (mode) {
            Mode.THINKING -> {
                val rr = r * 1.28f
                arc.set(cx - rr, cy - rr, cx + rr, cy + rr)
                ring.strokeWidth = r * 0.07f
                ring.shader = SweepGradient(cx, cy, intArrayOf(alpha(color, 0), color), null)
                canvas.save(); canvas.rotate((t * 220f) % 360f, cx, cy)
                canvas.drawArc(arc, 0f, 300f, false, ring)
                canvas.restore()
            }
            Mode.SPEAKING, Mode.LISTENING -> {
                ring.shader = null
                ring.strokeWidth = r * 0.04f
                for (i in 0..1) {
                    val p = ((t * 0.9f + i * 0.5f) % 1f)
                    ring.color = alpha(color, ((1f - p) * (if (mode == Mode.SPEAKING) 150f else 90f * (0.3f + smooth))).toInt().coerceIn(0, 255))
                    canvas.drawCircle(cx, cy, r * (1.05f + p * 0.6f), ring)
                }
            }
            Mode.IDLE -> {}
        }
        if (isAttachedToWindow && visibility == VISIBLE) postInvalidateOnAnimation()
    }
}
