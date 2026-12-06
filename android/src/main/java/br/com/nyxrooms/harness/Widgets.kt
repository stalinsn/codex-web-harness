package br.com.nyxrooms.harness

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Matrix
import android.graphics.RectF
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Bottom-sheet body that follows the finger: dragging down on the grabber/title, or on the
 * content while it is scrolled to the top, moves the sheet; releasing past 25% of its height
 * (or with a fast fling) closes it, otherwise it springs back.
 */
@SuppressLint("ViewConstructor")
class DragSheet(context: Context, private val maxHeightFraction: Float, private val onClose: () -> Unit) : LinearLayout(context) {
    var scroll: ScrollView? = null
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var downY = 0f
    private var downX = 0f
    private var dragging = false
    private var tracker: VelocityTracker? = null

    init { orientation = VERTICAL; isClickable = true }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val cap = (resources.displayMetrics.heightPixels * maxHeightFraction).toInt()
        super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(min(cap, MeasureSpec.getSize(heightMeasureSpec).takeIf { it > 0 } ?: cap), MeasureSpec.AT_MOST))
    }

    private fun track(event: MotionEvent) {
        val copy = MotionEvent.obtain(event)
        copy.setLocation(event.rawX, event.rawY)
        (tracker ?: VelocityTracker.obtain().also { tracker = it }).addMovement(copy)
        copy.recycle()
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> { downY = event.rawY; downX = event.rawX; dragging = false; tracker?.recycle(); tracker = null; track(event) }
            MotionEvent.ACTION_MOVE -> {
                track(event)
                val dy = event.rawY - downY
                val atTop = scroll?.canScrollVertically(-1) != true
                if (dy > slop && abs(dy) > abs(event.rawX - downX) && atTop) { dragging = true; downY = event.rawY; parent?.requestDisallowInterceptTouchEvent(true); return true }
            }
        }
        return false
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        track(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> { downY = event.rawY; dragging = true; return true }
            MotionEvent.ACTION_MOVE -> { if (dragging) translationY = max(0f, event.rawY - downY); return true }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                val velocity = tracker?.let { it.computeCurrentVelocity(1000); it.yVelocity } ?: 0f
                tracker?.recycle(); tracker = null
                if (dragging && (translationY > height * 0.25f || (velocity > 1400 && translationY > 0))) close()
                else animate().translationY(0f).setDuration(160).start()
                dragging = false
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    fun close() = animate().translationY(height.toFloat().coerceAtLeast(1f)).setDuration(170).withEndAction { onClose() }.start()
}

/** Image view with pinch zoom, drag, double tap to zoom/reset and a single-tap callback. */
@SuppressLint("ViewConstructor", "ClickableViewAccessibility")
class ZoomImageView(context: Context, private val onTap: () -> Unit) : ImageView(context) {
    private val base = Matrix()
    private val current = Matrix()
    private var scale = 1f
    private val scaler = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScale(detector: ScaleGestureDetector): Boolean {
            val next = (scale * detector.scaleFactor).coerceIn(1f, 6f)
            val factor = next / scale
            scale = next
            current.postScale(factor, factor, detector.focusX, detector.focusY)
            clamp(); imageMatrix = current
            return true
        }
    })
    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onSingleTapConfirmed(e: MotionEvent): Boolean { onTap(); return true }
        override fun onDoubleTap(e: MotionEvent): Boolean {
            if (scale > 1.05f) reset() else { scale = 2.5f; current.postScale(2.5f, 2.5f, e.x, e.y); clamp(); imageMatrix = current }
            return true
        }
        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
            if (scale <= 1.01f) return false
            current.postTranslate(-dx, -dy); clamp(); imageMatrix = current
            return true
        }
    })

    init { scaleType = ScaleType.MATRIX }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) { super.onSizeChanged(w, h, oldw, oldh); reset() }
    override fun setImageBitmap(bm: android.graphics.Bitmap?) { super.setImageBitmap(bm); post { reset() } }

    fun reset() {
        val d = drawable ?: return
        if (width == 0 || height == 0) return
        base.setRectToRect(RectF(0f, 0f, d.intrinsicWidth.toFloat(), d.intrinsicHeight.toFloat()), RectF(0f, 0f, width.toFloat(), height.toFloat()), Matrix.ScaleToFit.CENTER)
        current.set(base); scale = 1f; imageMatrix = current
    }

    private fun clamp() {
        val d = drawable ?: return
        val rect = RectF(0f, 0f, d.intrinsicWidth.toFloat(), d.intrinsicHeight.toFloat())
        current.mapRect(rect)
        val dx = when { rect.width() <= width -> (width - rect.width()) / 2 - rect.left; rect.left > 0 -> -rect.left; rect.right < width -> width - rect.right; else -> 0f }
        val dy = when { rect.height() <= height -> (height - rect.height()) / 2 - rect.top; rect.top > 0 -> -rect.top; rect.bottom < height -> height - rect.bottom; else -> 0f }
        current.postTranslate(dx, dy)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        scaler.onTouchEvent(event)
        gestures.onTouchEvent(event)
        if (scale > 1.01f) parent?.requestDisallowInterceptTouchEvent(true)
        return true
    }

    val zoomed get() = scale > 1.01f
}

fun View.fadeIn() { alpha = 0f; animate().alpha(1f).setDuration(160).start() }

/**
 * Terminal output as plain text: drops ANSI/OSC escape sequences, applies backspaces and
 * carriage returns (a lone \r rewrites the current line, as progress bars do).
 */
fun cleanTerminal(raw: String): String {
    val noEscapes = raw
        .replace(Regex("\u001B\\][^\u0007\u001B]*(?:\u0007|\u001B\\\\)"), "")
        .replace(Regex("\u001B\\[[0-?]*[ -/]*[@-~]"), "")
        .replace(Regex("\u001B[()][A-Za-z0-9]"), "")
        .replace(Regex("\u001B[=>78MDEHc]"), "")
        .replace("\r\n", "\n")
    val out = StringBuilder()
    var lineStart = 0
    for (ch in noEscapes) {
        when (ch) {
            '\n' -> { out.append('\n'); lineStart = out.length }
            '\r' -> out.setLength(lineStart)
            '\b' -> if (out.length > lineStart) out.setLength(out.length - 1)
            '\u0007' -> {}
            else -> if (ch >= ' ' || ch == '\t') out.append(ch)
        }
    }
    return out.toString()
}

/**
 * Animated gradient border ("shimmer") drawn as a view foreground: a light sweep travels around
 * the composer while the accurate transcript is being prepared.
 */
class ShimmerBorder(private val radiusPx: Float, private val strokePx: Float) : android.graphics.drawable.Drawable() {
    private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { style = android.graphics.Paint.Style.STROKE; strokeWidth = strokePx }
    private val matrix = android.graphics.Matrix()
    private var phase = 0f
    private val animator = android.animation.ValueAnimator.ofFloat(0f, 360f).apply {
        duration = 1800; repeatCount = android.animation.ValueAnimator.INFINITE; interpolator = android.view.animation.LinearInterpolator()
        addUpdateListener { phase = it.animatedValue as Float; invalidateSelf() }
    }
    fun start() { if (!animator.isStarted) animator.start() }
    fun stop() { animator.cancel() }
    override fun draw(canvas: android.graphics.Canvas) {
        val b = bounds; if (b.isEmpty) return
        val cx = b.exactCenterX(); val cy = b.exactCenterY()
        if (paint.shader == null) paint.shader = android.graphics.SweepGradient(cx, cy,
            intArrayOf(0x00a7b2ff, 0xffa7b2ff.toInt(), 0xff7dd3fc.toInt(), 0xffc4b5fd.toInt(), 0x00a7b2ff, 0x00a7b2ff),
            floatArrayOf(0f, 0.12f, 0.22f, 0.32f, 0.45f, 1f))
        matrix.setRotate(phase, cx, cy); paint.shader.setLocalMatrix(matrix)
        val half = strokePx / 2
        canvas.drawRoundRect(b.left + half, b.top + half, b.right - half, b.bottom - half, radiusPx, radiusPx, paint)
    }
    override fun onBoundsChange(bounds: android.graphics.Rect) { paint.shader = null }
    override fun setAlpha(alpha: Int) { paint.alpha = alpha }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter }
    @Deprecated("Deprecated in Java") override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}

/**
 * Design system rule: the app never shows Android's stock dialogs. HDialog is the app's own
 * dialog (dark card over a scrim, app typography and buttons) with the same builder API that
 * AlertDialog.Builder had, so every confirmation, alert and choice list looks like the app.
 */
class HDialog(private val a: android.app.Activity) {
    private val kit = Kit(a)
    private var title: CharSequence = ""
    private var message: CharSequence = ""
    private var custom: View? = null
    private var cancelable = true
    private var items: Array<out CharSequence>? = null
    private var itemsListener: android.content.DialogInterface.OnClickListener? = null
    private val buttons = mutableListOf<Triple<Int, CharSequence, android.content.DialogInterface.OnClickListener?>>()

    fun setTitle(value: CharSequence?) = apply { title = value ?: "" }
    fun setMessage(value: CharSequence?) = apply { message = value ?: "" }
    fun setView(view: View) = apply { custom = view }
    fun setCancelable(value: Boolean) = apply { cancelable = value }
    fun setItems(list: Array<out CharSequence>, listener: android.content.DialogInterface.OnClickListener) = apply { items = list; itemsListener = listener }
    fun setPositiveButton(text: CharSequence, listener: android.content.DialogInterface.OnClickListener?) = apply { buttons += Triple(android.content.DialogInterface.BUTTON_POSITIVE, text, listener) }
    fun setNegativeButton(text: CharSequence, listener: android.content.DialogInterface.OnClickListener?) = apply { buttons += Triple(android.content.DialogInterface.BUTTON_NEGATIVE, text, listener) }
    fun setNeutralButton(text: CharSequence, listener: android.content.DialogInterface.OnClickListener?) = apply { buttons += Triple(android.content.DialogInterface.BUTTON_NEUTRAL, text, listener) }

    fun show(): android.app.Dialog = create().also { it.show() }

    fun create(): android.app.Dialog {
        val dialog = android.app.Dialog(a, android.R.style.Theme_Translucent_NoTitleBar)
        val root = android.widget.FrameLayout(a)
        Overlay.track(root)
        val scrim = View(a).apply { setBackgroundColor(0x9e04050a.toInt()); setOnClickListener { if (cancelable) dialog.dismiss() } }
        root.addView(scrim, android.widget.FrameLayout.LayoutParams(MATCH, MATCH))
        val card = kit.column().apply {
            background = kit.shape(0xff14171d.toInt(), 22, 1, C.LINE2); setPadding(kit.dp(20), kit.dp(18), kit.dp(20), kit.dp(14)); elevation = kit.dp(12).toFloat()
            isClickable = true
        }
        if (title.isNotEmpty()) card.addView(kit.text(title, 17f, bold = true), kit.lp(bottom = 8))
        val content = kit.column()
        if (message.isNotEmpty()) content.addView(kit.text(message, 14f, C.TX2).apply { setLineSpacing(0f, 1.15f); setTextIsSelectable(true) })
        custom?.let { (it.parent as? android.view.ViewGroup)?.removeView(it); content.addView(it, kit.lp(top = if (message.isNotEmpty()) 10 else 0)) }
        items?.forEachIndexed { index, label ->
            content.addView(kit.text(label, 15f, C.TX).apply {
                setPadding(kit.dp(4), kit.dp(12), kit.dp(4), kit.dp(12)); background = kit.shape(android.graphics.Color.TRANSPARENT, 10)
                setOnClickListener { dialog.dismiss(); itemsListener?.onClick(dialog, index) }
            })
        }
        val maxHeight = (a.resources.displayMetrics.heightPixels * 0.6).toInt()
        val scroll = object : ScrollView(a) {
            override fun onMeasure(w: Int, h: Int) = super.onMeasure(w, View.MeasureSpec.makeMeasureSpec(maxHeight, View.MeasureSpec.AT_MOST))
        }.apply { addView(content); isVerticalScrollBarEnabled = false }
        card.addView(scroll, kit.lp())
        if (buttons.isNotEmpty()) {
            val row = kit.row().apply { gravity = android.view.Gravity.END or android.view.Gravity.CENTER_VERTICAL }
            val ordered = buttons.sortedBy { when (it.first) { android.content.DialogInterface.BUTTON_NEUTRAL -> 0; android.content.DialogInterface.BUTTON_NEGATIVE -> 1; else -> 2 } }
            ordered.forEach { (which, label, listener) ->
                if (which == android.content.DialogInterface.BUTTON_NEUTRAL) { row.addView(kit.action(label.toString()) { dialog.dismiss(); listener?.onClick(dialog, which) }, kit.lp(WRAP, kit.dp(42), end = 8)); row.addView(kit.space(), kit.lp(0, 1, 1f)) }
                else row.addView(kit.action(label.toString(), primary = which == android.content.DialogInterface.BUTTON_POSITIVE) { dialog.dismiss(); listener?.onClick(dialog, which) }, kit.lp(WRAP, kit.dp(42), start = 8))
            }
            card.addView(row, kit.lp(top = 14))
        }
        root.addView(card, android.widget.FrameLayout.LayoutParams(MATCH, WRAP, android.view.Gravity.CENTER).apply { setMargins(kit.dp(22), 0, kit.dp(22), 0) })
        card.alpha = 0f; card.scaleX = 0.96f; card.scaleY = 0.96f
        card.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(150).start()
        dialog.setContentView(root)
        dialog.setCancelable(cancelable)
        dialog.window?.apply { setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT)); setLayout(MATCH, MATCH); statusBarColor = android.graphics.Color.TRANSPARENT }
        return dialog
    }
}

/** Topmost on-screen layer (activity content, or the latest open sheet/dialog/viewer). */
object Overlay {
    private val roots = ArrayList<android.widget.FrameLayout>()
    /** Call on a dialog/sheet root: it becomes the overlay host while attached. */
    fun track(root: android.widget.FrameLayout) {
        root.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) { roots.remove(root); roots.add(root) }
            override fun onViewDetachedFromWindow(v: View) { roots.remove(root) }
        })
    }
    fun top(a: android.app.Activity): android.widget.FrameLayout =
        roots.lastOrNull { it.isAttachedToWindow } ?: a.findViewById(android.R.id.content)
}

/** The app's own snackbar (replaces Android toasts): optional action, auto-hides. */
object Snack {
    private var current: View? = null
    fun show(a: android.app.Activity, text: CharSequence, action: String? = null, onAction: (() -> Unit)? = null) {
        val kit = Kit(a)
        current?.let { (it.parent as? android.view.ViewGroup)?.removeView(it) }
        val bar = kit.row().apply {
            background = kit.shape(0xff20242d.toInt(), 16, 1, C.LINE2); setPadding(kit.dp(16), kit.dp(12), kit.dp(10), kit.dp(12)); elevation = kit.dp(10).toFloat()
        }
        bar.addView(kit.text(text, 13.5f, C.TX).apply { maxLines = 4 }, kit.lp(0, WRAP, 1f))
        if (action != null) bar.addView(kit.text(action, 13.5f, C.LAV, bold = true).apply {
            setPadding(kit.dp(12), kit.dp(6), kit.dp(6), kit.dp(6)); setOnClickListener { (bar.parent as? android.view.ViewGroup)?.removeView(bar); onAction?.invoke() }
        })
        val host = Overlay.top(a)
        host.addView(bar, android.widget.FrameLayout.LayoutParams(MATCH, WRAP, android.view.Gravity.BOTTOM).apply { setMargins(kit.dp(12), 0, kit.dp(12), kit.dp(92)) })
        current = bar
        bar.alpha = 0f; bar.translationY = kit.dp(16).toFloat(); bar.animate().alpha(1f).translationY(0f).setDuration(160).start()
        bar.postDelayed({ bar.animate().alpha(0f).setDuration(200).withEndAction { (bar.parent as? android.view.ViewGroup)?.removeView(bar); if (current === bar) current = null }.start() }, if (action != null) 6000 else 3500)
    }
}
