// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Two screens of a computer at once in the app's own viewer, each through a TdStream of its own (TdPictures in TdPicture.kt, the
// panes in viewer.js). This device is the computer too: it encodes two painted screens and sends them to itself, so it needs no other:
//   gradlew connectedStandardDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.twindesk.android.PanesTest
package com.twindesk.android

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Bundle
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.SecureRandom
import kotlin.concurrent.thread
import kotlin.math.abs

private const val W = 1280
private const val H = 720

// A screen of one colour with something that moves in its corner, as core/screen/tdscreen.cpp sends one.
private class Sharer(private val colour: Int) {
    val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
    private val line = TdNative.shareOpen(key, 30, 4_000_000, 500_000, 4_000_000)
    val port = TdNative.sharePort(line)
    @Volatile private var end = false
    private val work = thread {
        val codec = MediaCodec.createEncoderByType("video/avc")
        codec.configure(MediaFormat.createVideoFormat("video/avc", W, H).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, 2_000_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, 15)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 60)
        }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val into = codec.createInputSurface()
        codec.start()
        var sets = ByteArray(0)
        val info = MediaCodec.BufferInfo()
        var n = 0
        while (!end) {
            when (TdNative.shareNext(line)) {
                0 -> { Thread.sleep(5); continue }
                2 -> codec.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
            }
            val c = into.lockHardwareCanvas()
            c.drawColor(colour or (255 shl 24))
            c.drawRect((n % 20) * 4f, 0f, (n % 20) * 4f + 20, 20f, android.graphics.Paint().apply { color = Color.WHITE })
            into.unlockCanvasAndPost(c)
            n++
            val until = SystemClock.elapsedRealtime() + 2000
            while (!end && SystemClock.elapsedRealtime() < until) { // the one just drawn
                val i = codec.dequeueOutputBuffer(info, 20_000)
                if (i < 0) continue
                val b = codec.getOutputBuffer(i)!!
                val setup = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                if (setup) sets = ByteArray(info.size).also { b.position(info.offset); b.get(it) }
                else {
                    val sync = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                    val head = byteArrayOf(1, if (sync) 1 else 0, W.toByte(), (W shr 8).toByte(), H.toByte(), (H shr 8).toByte(), 0, 0) // core/screen/picture.h
                    TdNative.sharePush(line, info.presentationTimeUs, sync, if (sync) head + sets else head, b, info.offset, info.size)
                }
                codec.releaseOutputBuffer(i, false)
                if (!setup) break
            }
            Thread.sleep(50)
        }
        codec.stop(); codec.release(); into.release()
        TdNative.shareClose(line)
    }
    fun close() { end = true; work.join(5000) }
}

@RunWith(AndroidJUnit4::class)
class PanesTest {
    private val test = InstrumentationRegistry.getInstrumentation()
    private val ctx = test.targetContext
    private val screen = Core.get(ctx).screen
    private val red = 0xc02020
    private val blue = 0x2040c0

    private fun shot(name: String): Bitmap = test.uiAutomation.takeScreenshot().copy(Bitmap.Config.ARGB_8888, false).also { b ->
        File(ctx.getExternalFilesDir(null), "$name.png").outputStream().use { b.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun near(p: Int, c: Int, dim: Double = 1.0) = listOf(16, 8, 0).all { abs((p shr it and 255) - (c shr it and 255) * dim) < 40 }

    @Test fun twoScreens() {
        assertTrue("the library isn’t in this build", TdNative.there)
        Core.get(ctx).store.setPrefsString("screen.view", "focus")
        val activity = test.startActivitySync(Intent(ctx, ViewerActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as ViewerActivity
        val host = ViewerActivity::class.java.getDeclaredField("host").apply { isAccessible = true }.get(activity) as WebHost
        val sharers = listOf(Sharer(red), Sharer(blue))
        try {
            fun offer(ch: Int) = test.runOnMainSync {
                val s = sharers[ch]
                val of = { m: org.json.JSONObject -> if (ch > 0) m.put("ch", ch) else m }
                host.post(of(msg("screen.state", "on" to true, "mode" to "mirror", // the red one is at the right of the blue one
                    "display" to msg("d", "id" to "$ch", "x" to (if (ch == 0) W else 0), "y" to 0, "w" to W, "h" to H, "primary" to (ch == 0)))))
                assertTrue(screen.pictures!!.made(ch).join(10 + ch, s.key, "127.0.0.1", s.port) { throw AssertionError("screen $ch: $it") } > 0)
                host.post(of(msg("tds.offer", "session" to 10 + ch, "viewerGeneration" to 1)))
            }
            test.runOnMainSync { host.post(screen.opts().put("inputOn", true)) }
            val at = IntArray(2)
            fun until(name: String, what: (Bitmap, (Double, Double) -> Int) -> Boolean) {
                val end = SystemClock.elapsedRealtime() + 25_000
                while (true) {
                    host.view.getLocationOnScreen(at)
                    val b = shot(name)
                    val p = { x: Double, y: Double -> b.getPixel((at[0] + host.view.width * x).toInt().coerceIn(0, b.width - 1), (at[1] + host.view.height * y).toInt().coerceIn(0, b.height - 1)) }
                    if (what(b, p)) return
                    if (SystemClock.elapsedRealtime() > end) throw AssertionError("never: $name; down the middle ${(1..19).joinToString { "%06x".format(p(0.25, it / 20.0) and 0xffffff) }}")
                    Thread.sleep(300)
                }
            }

            offer(0)
            until("1-one") { _, p -> near(p(0.25, 0.5), red) }
            offer(1)
            // Held upright: the red one large below, the end of the blue one, dimmed, in the top tenth.
            until("2-focus") { _, p -> near(p(0.25, 0.55), red) && near(p(0.25, 0.09), blue, 0.6) && p(0.25, 0.25) and 0xffffff == 0 }

            Thread.sleep(4500) // the bar goes by itself
            val (x, y) = at[0] + host.view.width * 0.2f to at[1] + host.view.height * 0.07f
            val t = SystemClock.uptimeMillis()
            for ((what, late) in listOf(MotionEvent.ACTION_DOWN to 0, MotionEvent.ACTION_UP to 60)) {
                MotionEvent.obtain(t, t + late, what, x, y, 0).apply { source = InputDevice.SOURCE_TOUCHSCREEN }.let { test.uiAutomation.injectInputEvent(it, true); it.recycle() }
                Thread.sleep(60)
            }
            until("3-slid") { _, p -> near(p(0.25, 0.45), blue) && near(p(0.25, 0.91), red, 0.6) }

            test.runOnMainSync { host.view.evaluateJavascript("document.querySelector('#td-screens button').click()", null) }
            until("4-all") { _, p -> near(p(0.25, 0.25), blue) && near(p(0.25, 0.75), red) }

            test.runOnMainSync { screen.pictures!!.leave(1); host.post(msg("screen.state", "ch" to 1, "on" to false)) }
            until("5-one-again") { _, p -> near(p(0.25, 0.5), red) && (1..19).none { near(p(0.25, it / 20.0), blue) } }
        } finally {
            test.runOnMainSync { activity.finish() }
            sharers.forEach { it.close() }
        }
    }
}
