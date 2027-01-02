// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The computer's screen through TdStream (docs/tdstream.md): core/screen/android/view.cpp takes it off the network and
// decodes it onto a Surface under viewer.html. The page stays on top, see-through, with all it does: touch, pen,
// zoom, keyboard, the gamepad. With an older computer, on the cable, or in a build without the library, the page
// plays WebRTC itself as before.
package com.twindesk.android

import android.content.Context
import android.graphics.Outline
import android.graphics.SurfaceTexture
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import org.json.JSONObject
import kotlin.math.min
import kotlin.math.roundToInt

object TdNative {
    // Is it in this build? Said to the computer in hello (Link).
    val there: Boolean by lazy { runCatching { System.loadLibrary("tdview") }.onFailure { Log.i("TwinDesk", "no TdStream here: ${it.message}") }.isSuccess }

    external fun open(key: ByteArray, ip: String, port: Int): Long // 0: it can't
    external fun port(h: Long): Int
    external fun surface(h: Long, s: Surface?)
    external fun stats(h: Long, out: LongArray) // ms since the other side was heard (-1: never), width, height, pictures, refused, bytes, packets of sound, how loud it was since (0..1000), pictures not shown (a newer one was there)
    external fun sound(h: Long, on: Boolean) // the sound that comes with it
    external fun close(h: Long)

    // This phone's own screen (Mirror.kt), core/screen/android/share.cpp.
    external fun shareOpen(key: ByteArray, fps: Int, start: Int, least: Int, most: Int): Long // bits a second; 0: it can't
    external fun sharePort(h: Long): Int
    external fun shareNext(h: Long): Int // 0: no room for a picture now, 1: encode one, 2: a key frame
    external fun sharePush(h: Long, us: Long, key: Boolean, head: ByteArray, data: java.nio.ByteBuffer, from: Int, size: Int) // head: before it, in one
    external fun shareStats(h: Long, out: LongArray) // bits a second, ms since the other side was heard (-1: never)
    external fun shareHeard(h: Long, ms: Int): ByteArray? // the next thing the computer said there, or null after that long
    external fun shareClose(h: Long) // no other call may still be running

    // The sound lane (SoundLane.kt), core/screen/android/lane.cpp.
    external fun laneHear(key: ByteArray, ms: Int, hold: Int): Long // a computer's sound, played here; 0: it can't
    external fun laneSay(key: ByteArray): Long // this phone's, there
    external fun lanePort(h: Long): Int
    external fun laneTo(h: Long, ip: String, port: Int): Boolean
    external fun lanePush(h: Long, data: java.nio.ByteBuffer, bytes: Int) // direct: 48 kHz stereo, 16 bits
    external fun laneStats(h: Long, out: LongArray) // ms since the other side was heard (-1: never), packets that came
    external fun laneClose(h: Long)
}

// Everything here is on the main thread.
// The computer's other monitors (ch 1 to 3, TdPictures below) have one each, that says its ch.
class TdPicture(private val ctx: Context, private val ch: Int = 0, private val tell: (JSONObject) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private val post = { m: JSONObject -> tell(if (ch > 0) m.put("ch", ch) else m) }
    // By itself the picture is a Surface of its own, the shortest way to the glass. Beside others it's a part of this window
    // instead: only that is clipped to its pane, has round corners and is dimmed.
    private var picture: View = surface()
    private var drawn: Surface? = null // the one in the window
    val view: FrameLayout = object : FrameLayout(ctx) {
        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) { super.onSizeChanged(w, h, oldw, oldh); post { fit() } }
    }.apply {
        if (ch == 0) setBackgroundColor(android.graphics.Color.BLACK)
        addView(picture, FrameLayout.LayoutParams(1, 1, Gravity.CENTER))
    }
    @Volatile private var handle = 0L
    val on get() = handle != 0L
    private var session = 0
    private var failed: ((String) -> Unit)? = null
    private var since = 0L
    private var up = false
    private var w = 0
    private var h = 0
    private val said = LongArray(9)
    private var statsAt = 0L
    private var loudest = 0L
    var loud = 0L // how loud the sound with it was lately, 0..1000
        private set
    // Is it heard? The page's: the setting, and does the computer send any.
    var sound = false
        set(on) { field = on; if (handle != 0L) TdNative.sound(handle, on) }
    private val tick = Runnable { look() }

    private fun surface() = SurfaceView(ctx).also { v ->
        v.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) { quick(holder.surface); if (handle != 0L && v === picture) TdNative.surface(handle, holder.surface) }
            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}
            override fun surfaceDestroyed(holder: SurfaceHolder) { if (handle != 0L && v === picture) TdNative.surface(handle, null) }
        })
    }

    private fun texture() = TextureView(ctx).also { v ->
        round(v)
        v.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(t: SurfaceTexture, width: Int, height: Int) {
                if (v !== picture) return
                drawn = Surface(t).also { quick(it); if (handle != 0L) TdNative.surface(handle, it) }
            }
            override fun onSurfaceTextureSizeChanged(t: SurfaceTexture, width: Int, height: Int) {}
            override fun onSurfaceTextureDestroyed(t: SurfaceTexture): Boolean {
                if (v === picture) letGo()
                return true
            }
            override fun onSurfaceTextureUpdated(t: SurfaceTexture) {}
        }
    }

    private fun letGo() {
        if (handle != 0L) TdNative.surface(handle, null) // no decoder draws on it any more once this returns
        drawn?.release()
        drawn = null
    }

    private fun round(v: View) {
        v.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(o: View, outline: Outline) { outline.setRoundRect(0, 0, o.width, o.height, 14 * o.resources.displayMetrics.density) } // viewer.css .td-pane
        }
        v.clipToOutline = true
    }

    // Beside others, or by itself again.
    fun among(on: Boolean) {
        if (on == (picture is TextureView)) return
        val was = picture
        letGo()
        picture = if (on) texture() else surface()
        view.addView(picture, 0, FrameLayout.LayoutParams(1, 1, Gravity.CENTER))
        view.removeView(was)
        if (on) round(view) else { view.clipToOutline = false; view.outlineProvider = null }
        fit()
    }

    // The display's highest refresh rate while a screen is on it: each picture waits less for its turn, also at 60 a second.
    private fun quick(s: Surface) {
        if (android.os.Build.VERSION.SDK_INT < 30) return
        runCatching { picture.display?.supportedModes?.maxOfOrNull { it.refreshRate }?.let { s.setFrameRate(it, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT) } }
    }

    // Our port for the computer, or 0. failed(why): the line didn't come up, or broke; it's left by then.
    fun join(session: Int, key: ByteArray, ip: String, port: Int, failed: (String) -> Unit): Int {
        leave()
        handle = TdNative.open(key, ip, port)
        if (handle == 0L) return 0
        TdNative.sound(handle, sound)
        this.session = session
        this.failed = failed
        since = SystemClock.elapsedRealtime()
        up = false
        w = 0; h = 0; statsAt = 0
        ((picture as? SurfaceView)?.holder?.surface ?: drawn)?.takeIf { it.isValid }?.let { TdNative.surface(handle, it) }
        main.post(tick)
        return TdNative.port(handle)
    }

    fun leave() {
        main.removeCallbacks(tick)
        val h0 = handle
        if (h0 != 0L) {
            TdNative.surface(h0, null) // now: the next one may want it at once
            kotlin.concurrent.thread(name = "tds-close") { TdNative.close(h0) } // the speaker may take seconds to let go
        }
        handle = 0
        failed = null
        place(0.0, 0.0, 1.0)
        w = 0; h = 0
        fit()
    }

    // The page's zoom, in the page's pixels made the screen's.
    fun place(x: Double, y: Double, zoom: Double) {
        picture.translationX = x.toFloat()
        picture.translationY = y.toFloat()
        picture.scaleX = zoom.toFloat()
        picture.scaleY = zoom.toFloat()
    }

    private fun look() {
        if (handle == 0L) return
        TdNative.stats(handle, said)
        if (said[7] > loudest) loudest = said[7]
        val now = SystemClock.elapsedRealtime()
        if (said[0] in 0..999) up = true
        if (if (up) said[0] > 5000 else now - since > 6000) {
            val tell = failed
            val why = if (up) "the other side has gone" else "the line didn’t come up"
            leave()
            tell?.invoke(why)
            return
        }
        if (said[1] > 0 && (w != said[1].toInt() || h != said[2].toInt())) {
            w = said[1].toInt(); h = said[2].toInt()
            fit()
            post(msg("tds.size", "session" to session, "w" to w, "h" to h))
        }
        if (w > 0 && now - statsAt >= 1000) {
            statsAt = now
            loud = loudest; loudest = 0
            post(msg("tds.stats", "session" to session, "at" to now, "pictures" to said[3] - said[8], "refused" to said[4] + said[8], "bytes" to said[5]))
        }
        main.postDelayed(tick, if (w > 0) 250 else 50)
    }

    // The whole picture in the middle, as the page counts it (viewer.js fitRect).
    private fun fit() {
        val p = picture.layoutParams
        val k = if (w > 0 && h > 0) min(view.width / w.toDouble(), view.height / h.toDouble()) else 0.0
        val nw = if (k > 0) (w * k).roundToInt() else view.width
        val nh = if (k > 0) (h * k).roundToInt() else view.height
        if (nw <= 0 || nh <= 0 || (p.width == nw && p.height == nh)) return
        p.width = nw; p.height = nh
        picture.layoutParams = p
    }

    fun gone() { leave(); letGo() } // for good

    companion object {
        fun key(hex: String): ByteArray? =
            if (hex.length != 64 || hex.any { it !in "0123456789abcdef" }) null else ByteArray(32) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }
}

// The computer's screens under the page: the one it shares, and while the page shows several, each other one in its pane. The page
// lays the panes out and says where they are; here they go the same way at the same time (viewer.js writePane).
class TdPictures(private val ctx: Context, private val post: (JSONObject) -> Unit) {
    private class Pane(val w: Int, val h: Int, val x: Float, val y: Float, val scale: Float, val dim: Float)
    val first = TdPicture(ctx, 0, post)
    private val more = HashMap<Int, TdPicture>()
    private val panes = HashMap<Int, Pane>()
    val view = FrameLayout(ctx).apply {
        setBackgroundColor(android.graphics.Color.BLACK)
        addView(first.view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    }

    fun of(ch: Int): TdPicture? = if (ch == 0) first else more[ch]

    fun made(ch: Int): TdPicture = if (ch == 0) first else more.getOrPut(ch) {
        TdPicture(ctx, ch, post).also {
            it.among(true)
            view.addView(it.view, FrameLayout.LayoutParams(0, 0))
            panes[ch]?.let { p -> put(it, p, false) }
        }
    }

    // Where the page has screen ch now, in the screen's pixels. w 0: no pane any more.
    fun pane(ch: Int, x: Double, y: Double, w: Double, h: Double, scale: Double, dim: Double, slide: Boolean) {
        if (w < 1 || h < 1) {
            panes.remove(ch)
            if (ch > 0) { if (more[ch]?.on == false) leave(ch); return } // one that's on is new, its pane is still to come
            first.view.animate().cancel()
            first.view.apply { translationX = 0f; translationY = 0f; scaleX = 1f; scaleY = 1f; alpha = 1f }
            first.view.layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
            return first.among(false)
        }
        val p = Pane(w.roundToInt(), h.roundToInt(), x.toFloat(), y.toFloat(), scale.toFloat(), dim.toFloat())
        panes[ch] = p
        put(of(ch) ?: return, p, slide)
    }

    private fun put(it: TdPicture, p: Pane, slide: Boolean) {
        it.among(true)
        val v = it.view
        val l = v.layoutParams
        if (l.width != p.w || l.height != p.h) v.layoutParams = FrameLayout.LayoutParams(p.w, p.h)
        v.pivotX = p.w / 2f
        v.pivotY = p.h / 2f
        v.animate().cancel()
        if (slide) v.animate().translationX(p.x).translationY(p.y).scaleX(p.scale).scaleY(p.scale).alpha(p.dim).setDuration(460).setInterpolator(SLIDE)
        else v.apply { translationX = p.x; translationY = p.y; scaleX = p.scale; scaleY = p.scale; alpha = p.dim }
    }

    fun leave(ch: Int) {
        if (ch == 0) return first.leave()
        val it = more.remove(ch) ?: return
        it.view.animate().cancel()
        it.gone()
        view.removeView(it.view)
    }

    fun leaveMore() { for (ch in more.keys.toList()) leave(ch) }

    private companion object { val SLIDE = PathInterpolator(0.2f, 1.04f, 0.3f, 1f) } // viewer.js SLIDE
}
