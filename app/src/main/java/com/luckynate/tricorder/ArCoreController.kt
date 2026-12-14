package com.luckynate.tricorder

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.view.Surface
import android.view.View
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Config
import com.google.ar.core.Frame
import com.google.ar.core.Plane
import com.google.ar.core.Pose
import com.google.ar.core.Session
import com.google.ar.core.TrackingState
import com.google.ar.core.exceptions.CameraNotAvailableException
import com.google.ar.core.exceptions.UnavailableApkTooOldException
import com.google.ar.core.exceptions.UnavailableArcoreNotInstalledException
import com.google.ar.core.exceptions.UnavailableDeviceNotCompatibleException
import com.google.ar.core.exceptions.UnavailableSdkTooOldException
import com.google.ar.core.exceptions.UnavailableUserDeclinedInstallationException
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sign
import kotlin.math.sin

// The direction of the AR world against north, kept live at ten readings a
// second, like every other reading in the app.
private const val DIRECTION_INTERVAL_NANOS = 100_000_000L
// A large compass error is turned down a little at each tick, so the world eases
// to north instead of jumping.
private const val DIRECTION_STEP_DEGREES = 2f
// The GPS course may set the world only while the camera is within 60 degrees of
// the horizon. A steeper phone does not point the way you walk.
private const val COURSE_MIN_HORIZONTAL = 0.5f
// Ten poses a second reach the page, like every other reading.
private const val POSE_INTERVAL_NANOS = 100_000_000L
// A phone that does not move sends one pose a second, so the page is not kept
// busy for nothing.
private const val STILL_INTERVAL_NANOS = 1_000_000_000L

class ArPosePayload(
    val matrix: FloatArray,
    val focalPixels: Float,
    val imageWidth: Int,
    val imageHeight: Int,
    // Camera height above the floor plane ARCore found. Zero when it has none.
    val eyeHeight: Float,
    val floorFound: Boolean,
    val tracking: Boolean,
    // Where the camera is now, in metres east, north and up from the place AR
    // started. ARCore keeps this to about a centimetre while the phone moves.
    // These metres are in the AR world itself, which never moves, so a change
    // of north cannot move a reading that was already taken.
    val posEast: Float,
    val posNorth: Float,
    val posUp: Float,
    // How far the AR world is turned from true north, in degrees east. The page
    // turns a reading by this when it uses it, so the reading is always shown
    // against the newest north.
    val turnDegrees: Float
)

// ARCore tracking for the AR 3D view.
//
// ARCore sees how the phone moves with the camera, so the direction of the
// picture no longer depends on the compass alone. The floor it finds gives the
// real height of the camera above the ground.
//
// The pose is sent to the page in the same shape the rotation-vector sensor
// uses: a 3x3 matrix whose rows map a device axis to east, north and up. The
// page keeps one projection, so the ground map and the markers stay together.
class ArCoreController(
    private val activity: Activity,
    // The rotation-vector matrix, whose rows map a device axis to east, north
    // and up. Its north works at any tilt.
    private val deviceToWorld: () -> FloatArray?,
    // True north minus magnetic north, in degrees.
    private val declinationDegrees: () -> Float,
    // The way you travel, in degrees east of true north. Android gives a course
    // only while the phone moves, so a stale one is not sent.
    private val travelCourseDegrees: () -> Float?,
    private val onStatus: (String) -> Unit,
    private val onPose: (ArPosePayload) -> Unit,
    private val onTrackingChanged: (Boolean) -> Unit,
    private val onCalibration: (heading: Float, offset: Float) -> Unit
) : GLSurfaceView.Renderer {

    val view = GLSurfaceView(activity)

    private var session: Session? = null
    private var background: ArBackgroundRenderer? = null
    private var running = false
    // True while the page wants AR. A start that did not finish, because AR
    // support was still installing or the camera permission was not given yet,
    // gets another try when the app comes back.
    private var wanted = false
    // True only when a start stopped for AR support or the camera permission,
    // the two cases that a return to the app can fix.
    private var retryStart = false
    private var installRequested = false
    private var trackingSent = false
    private var updateErrorReported = false
    private var floorY: Float? = null
    private var yawOffsetDegrees: Float? = null
    private var lastCalibrationOffset: Float? = null
    private var lastDirectionNanos = 0L
    private var lastSendNanos = 0L
    private var lastTranslation: FloatArray? = null
    private var lastRotation: FloatArray? = null
    private var lastTurnSent = Float.NaN
    private var lastFloorSent: Float? = null

    init {
        view.setEGLContextClientVersion(2)
        view.preserveEGLContextOnPause = true
        view.setRenderer(this)
        view.renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
        view.visibility = View.GONE
        view.setZOrderMediaOverlay(false)
    }

    fun start() {
        if (running) {
            // AR is already on. A page that lost its state, because the view
            // was left and entered again or the page was reloaded, waits for
            // the news that AR is live. Send it again instead of returning
            // without a word, so the page stops its own camera and shows the
            // AR picture.
            announceLive()
            return
        }
        wanted = true
        if (!cameraGranted()) {
            failStart("Camera permission is needed for AR")
            retryStart = true
            return
        }

        try {
            when (ArCoreApk.getInstance().requestInstall(activity, !installRequested)) {
                ArCoreApk.InstallStatus.INSTALL_REQUESTED -> {
                    installRequested = true
                    retryStart = true
                    onStatus("Installing AR support")
                    return
                }
                ArCoreApk.InstallStatus.INSTALLED -> Unit
            }
        } catch (error: UnavailableUserDeclinedInstallationException) {
            failStart("AR support was not installed")
            return
        } catch (error: Exception) {
            failStart("AR support is not available")
            return
        }

        if (!ensureSession()) return

        floorY = null
        yawOffsetDegrees = null
        lastCalibrationOffset = null
        lastDirectionNanos = 0L
        lastSendNanos = 0L
        lastTranslation = null
        lastRotation = null
        lastTurnSent = Float.NaN
        lastFloorSent = null
        updateErrorReported = false
        retryStart = false
        running = true
        view.visibility = View.VISIBLE
        view.onResume()

        announceLive()
    }

    // Tell the page that ARCore is running now, not when tracking starts. The
    // page then stops its own camera and shows the AR picture. Before this, a
    // tipped phone left the page waiting for a message that never came.
    //
    // The message is safe to send twice: the page only turns its own camera
    // off and shows the AR picture again.
    private fun announceLive() {
        trackingSent = true
        onTrackingChanged(true)
    }

    // Tell the page that AR is not running, so it can show its own camera view
    // instead of waiting.
    private fun failStart(message: String) {
        retryStart = false
        onStatus(message)
        onTrackingChanged(false)
    }

    fun stop() {
        wanted = false
        retryStart = false
        running = false
        // The picture stops first, so it cannot ask a closed session for a frame.
        view.onPause()
        view.visibility = View.GONE
        try {
            session?.pause()
        } catch (_: Exception) {
        }
        try {
            session?.close()
        } catch (_: Exception) {
        }
        session = null
        floorY = null
        yawOffsetDegrees = null
        lastCalibrationOffset = null
        if (trackingSent) {
            trackingSent = false
            onTrackingChanged(false)
        }
    }

    fun onResume() {
        if (!running) {
            // A start that stopped for the AR install or the camera permission
            // is tried again now. This is harmless when AR is not wanted.
            if (wanted && retryStart && cameraGranted()) start()
            return
        }
        try {
            session?.resume()
        } catch (error: CameraNotAvailableException) {
            view.onPause()
            failStart("AR camera is not available")
            return
        } catch (_: Exception) {
        }
        view.onResume()
    }

    fun onPause() {
        if (!running) return
        // The picture stops first, so it cannot ask a paused session for a frame.
        view.onPause()
        try {
            session?.pause()
        } catch (_: Exception) {
        }
    }

    private fun cameraGranted(): Boolean {
        return activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    }

    private fun ensureSession(): Boolean {
        if (session != null) return true
        var created: Session? = null
        return try {
            val fresh = Session(activity)
            created = fresh
            val config = Config(fresh).apply {
                planeFindingMode = Config.PlaneFindingMode.HORIZONTAL
                lightEstimationMode = Config.LightEstimationMode.DISABLED
                focusMode = Config.FocusMode.AUTO
                updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
            }
            fresh.configure(config)
            // ARCore sends no frames until this call. A session that is set up
            // but not started stays paused, so tracking never begins.
            fresh.resume()
            session = fresh
            true
        } catch (error: UnavailableArcoreNotInstalledException) {
            closeQuietly(created)
            failStart("AR support is not installed")
            false
        } catch (error: UnavailableDeviceNotCompatibleException) {
            closeQuietly(created)
            failStart("This phone does not support AR")
            false
        } catch (error: UnavailableApkTooOldException) {
            closeQuietly(created)
            failStart("AR support needs an update")
            false
        } catch (error: UnavailableSdkTooOldException) {
            closeQuietly(created)
            failStart("AR support needs a newer Android")
            false
        } catch (error: CameraNotAvailableException) {
            closeQuietly(created)
            failStart("AR camera is not available")
            false
        } catch (error: Exception) {
            closeQuietly(created)
            failStart("AR session failed: ${error.message}")
            false
        }
    }

    private fun closeQuietly(target: Session?) {
        try {
            target?.close()
        } catch (_: Exception) {
        }
    }

    // ----- drawing -----

    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
        GLES20.glClearColor(0f, 0f, 0f, 0f)
        background = ArBackgroundRenderer().also {
            try {
                it.createOnGlThread(activity)
            } catch (error: Exception) {
                onStatus("AR picture failed: ${error.message}")
            }
        }
    }

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
        GLES20.glViewport(0, 0, width, height)
        try {
            session?.setDisplayGeometry(displayRotation(), width, height)
        } catch (_: Exception) {
        }
    }

    override fun onDrawFrame(gl: GL10?) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)

        val current = session ?: return
        val renderer = background ?: return

        try {
            current.setCameraTextureName(renderer.textureId)
        } catch (_: Exception) {
            return
        }

        val frame: Frame = try {
            current.update()
        } catch (error: CameraNotAvailableException) {
            // A pause of the app stops the picture first, so a late frame is not
            // a fault of the session.
            if (!running) return
            try {
                current.close()
            } catch (_: Exception) {
            }
            session = null
            failStart("AR camera is not available")
            return
        } catch (error: Exception) {
            // Say why once. A hidden frame fault leaves the view waiting for a
            // picture that never comes.
            reportUpdateError(error)
            return
        }

        // A fault in the picture or in the reading must not stop the app. The
        // page shows the reason in the status line instead.
        try {
            renderer.draw(frame)
        } catch (error: Exception) {
            reportUpdateError(error)
        }
        try {
            publishPose(frame)
        } catch (error: Exception) {
            reportUpdateError(error)
        }
    }

    private fun reportUpdateError(error: Exception) {
        if (updateErrorReported) return
        updateErrorReported = true
        onStatus("AR frame failed: ${error.message}")
    }

    private fun publishPose(frame: Frame) {
        val camera = frame.camera
        // A short loss of tracking is normal. Only "stop" ends AR on the page.
        if (camera.trackingState != TrackingState.TRACKING) return

        val now = System.nanoTime()
        val pose = camera.displayOrientedPose
        // The floor and the direction keep their own rate, so they run on every
        // frame even when no reading is sent.
        updateFloor(frame)
        val offset = updateDirection(pose, now)

        // Ten readings a second. A still phone sends one a second, so the page
        // is not kept busy for nothing.
        val moved = poseDiffers(pose, offset)
        val wait = if (moved || lastSendNanos == 0L) POSE_INTERVAL_NANOS else STILL_INTERVAL_NANOS
        if (now - lastSendNanos < wait) return
        lastSendNanos = now
        rememberPose(pose, offset)

        val intrinsics = try {
            camera.imageIntrinsics
        } catch (_: Exception) {
            null
        }
        val focal = intrinsics?.focalLength?.getOrNull(0) ?: 0f
        val size = intrinsics?.imageDimensions

        // The height comes from ARCore alone: the camera pose above the floor
        // plane it found. With no floor there is no height, and no guess.
        val floor = floorY
        val eyeHeight = if (floor != null) (pose.translation[1] - floor).coerceIn(0.3f, 2.6f) else 0f

        // The camera's place, kept in the AR world and not turned by north. The
        // direction of the world changes ten times a second, and a reading must
        // not move when it does. The page turns it when it uses it.
        val translation = pose.translation
        val place = toEnu(floatArrayOf(translation[0], translation[1], translation[2]), 0f)

        onPose(
            ArPosePayload(
                orientationMatrix(pose, offset),
                focal,
                size?.getOrNull(0) ?: 0,
                size?.getOrNull(1) ?: 0,
                eyeHeight,
                floor != null,
                true,
                place[0],
                place[1],
                place[2],
                offset
            )
        )
    }

    // True when the camera moved, turned, or found or lost the floor since the
    // last reading that was sent. One centimetre and a fifth of a degree are
    // the smallest changes that matter to the view. The compare is against the
    // last reading sent, not the last frame, so a slow move still arrives.
    private fun poseDiffers(pose: Pose, turn: Float): Boolean {
        val translation = pose.translation
        val rotation = pose.rotationQuaternion
        val previousTranslation = lastTranslation
        val previousRotation = lastRotation

        if (previousTranslation == null || previousRotation == null) return true
        if (lastFloorSent != floorY) return true
        if (abs(turn - lastTurnSent) > 0.2f) return true
        for (index in 0..2) {
            if (abs(translation[index] - previousTranslation[index]) > 0.01f) return true
        }
        for (index in 0..3) {
            if (abs(rotation[index] - previousRotation[index]) > 0.002f) return true
        }
        return false
    }

    // Keeps the reading that was sent, for the next compare.
    private fun rememberPose(pose: Pose, turn: Float) {
        lastTranslation = pose.translation.copyOf()
        lastRotation = pose.rotationQuaternion.copyOf()
        lastTurnSent = turn
        lastFloorSent = floorY
    }

    private fun updateFloor(frame: Frame) {
        var lowest: Float? = null
        for (plane in frame.getUpdatedTrackables(Plane::class.java)) {
            if (plane.trackingState != TrackingState.TRACKING) continue
            if (plane.type != Plane.Type.HORIZONTAL_UPWARD_FACING) continue
            val height = plane.centerPose.translation[1]
            if (lowest == null || height < lowest) lowest = height
        }
        if (lowest != null) floorY = lowest
    }

    // How far the AR world must turn so that its north matches true north. The
    // value is worked out ten times a second and eases to the new answer.
    //
    // The turn is the bearing of a phone axis in the AR world, minus the bearing
    // of the same axis from the compass. Any axis gives the same turn, so the
    // phone may lie flat, stand up or tip: north still comes out.
    //
    // The GPS course beats the compass while you walk, because it has no
    // magnetic error. It gives the way you travel, so it sets the turn only when
    // the camera looks near the horizon.
    private fun updateDirection(pose: Pose, now: Long): Float {
        if (now - lastDirectionNanos >= DIRECTION_INTERVAL_NANOS) {
            lastDirectionNanos = now
            val reading = readDirection(pose)
            if (reading != null) {
                val turn = wrapDegrees(reading.second - reading.first)
                yawOffsetDegrees = smoothTowards(yawOffsetDegrees, turn)
                reportCalibration(reading.first)
            }
        }
        // No north yet is no reason to lose the picture. The world keeps the
        // direction ARCore chose, and turns to north as soon as a reading lands.
        return yawOffsetDegrees ?: 0f
    }

    // The true bearing of a phone axis, and the bearing of that same axis in the
    // AR world. The pair gives the turn.
    private fun readDirection(pose: Pose): Pair<Float, Float>? {
        val camera = rotate(pose, 0f, 0f, -1f)
        val course = travelCourseDegrees()
        if (course != null && hypot(camera[0], camera[2]) > COURSE_MIN_HORIZONTAL) {
            val arBearing = bearingOf(camera)
            if (arBearing != null) return Pair(course, arBearing)
        }

        val matrix = deviceToWorld() ?: return null
        if (matrix.size != 9) return null
        val declination = declinationDegrees()

        // The axis closest to horizontal gives the surest bearing. A phone lying
        // flat has two vertical axes and one good one; this finds the good one.
        var best: Pair<Float, Float>? = null
        var widest = 0f
        for (axis in screenAxes(displayRotation())) {
            val ar = rotate(pose, axis.screen[0], axis.screen[1], axis.screen[2])
            val horizontal = hypot(ar[0], ar[2])
            if (horizontal <= widest) continue
            val arBearing = bearingOf(ar) ?: continue
            val magnetic = bearingOf(matrix, axis.device) ?: continue
            widest = horizontal
            best = Pair(wrapDegrees(magnetic + declination), arBearing)
        }
        return best
    }

    private class ScreenAxis(val screen: FloatArray, val device: FloatArray)

    // The screen axes, once in ARCore display coordinates and once in device
    // coordinates. The display can turn the screen axes away from the device.
    private fun screenAxes(display: Int): List<ScreenAxis> {
        val right = when (display) {
            Surface.ROTATION_90 -> floatArrayOf(0f, 1f, 0f)
            Surface.ROTATION_180 -> floatArrayOf(-1f, 0f, 0f)
            Surface.ROTATION_270 -> floatArrayOf(0f, -1f, 0f)
            else -> floatArrayOf(1f, 0f, 0f)
        }
        val up = when (display) {
            Surface.ROTATION_90 -> floatArrayOf(-1f, 0f, 0f)
            Surface.ROTATION_180 -> floatArrayOf(0f, -1f, 0f)
            Surface.ROTATION_270 -> floatArrayOf(1f, 0f, 0f)
            else -> floatArrayOf(0f, 1f, 0f)
        }
        return listOf(
            ScreenAxis(floatArrayOf(1f, 0f, 0f), right),
            ScreenAxis(floatArrayOf(0f, 1f, 0f), up),
            ScreenAxis(floatArrayOf(0f, 0f, 1f), floatArrayOf(0f, 0f, 1f))
        )
    }

    // The bearing of a direction in the AR world, in degrees east of its north.
    private fun bearingOf(direction: FloatArray): Float? {
        if (hypot(direction[0], direction[2]) < 1e-4f) return null
        return Math.toDegrees(atan2(direction[0], -direction[2]).toDouble()).toFloat()
    }

    // The bearing of a device axis, from the rotation-vector matrix whose rows
    // are east, north and up.
    private fun bearingOf(matrix: FloatArray, device: FloatArray): Float? {
        val east = matrix[0] * device[0] + matrix[1] * device[1] + matrix[2] * device[2]
        val north = matrix[3] * device[0] + matrix[4] * device[1] + matrix[5] * device[2]
        if (hypot(east, north) < 1e-4f) return null
        return Math.toDegrees(atan2(east, north).toDouble()).toFloat()
    }

    private fun smoothTowards(applied: Float?, target: Float): Float {
        if (applied == null) return target
        val turn = shortestTurn(applied, target)
        if (abs(turn) <= DIRECTION_STEP_DEGREES) return target
        return wrapDegrees(applied + sign(turn) * DIRECTION_STEP_DEGREES)
    }

    private fun shortestTurn(from: Float, to: Float): Float {
        val turn = wrapDegrees(to - from)
        return if (turn > 180f) turn - 360f else turn
    }

    private fun wrapDegrees(value: Float): Float {
        return ((value % 360f) + 360f) % 360f
    }

    // The calibration line shows the compass reading and the turn of the world.
    // The turn moves slowly, so the line is sent only when it moves.
    private fun reportCalibration(heading: Float) {
        val offset = yawOffsetDegrees ?: return
        val last = lastCalibrationOffset
        if (last != null && abs(shortestTurn(last, offset)) < 1f) return
        lastCalibrationOffset = offset
        onCalibration(heading, offset)
    }

    private fun orientationMatrix(pose: Pose, offsetDegrees: Float): FloatArray {
        val right = toEnu(rotate(pose, 1f, 0f, 0f), offsetDegrees)
        val up = toEnu(rotate(pose, 0f, 1f, 0f), offsetDegrees)
        val back = toEnu(rotate(pose, 0f, 0f, 1f), offsetDegrees)

        // Rows map a device axis to east, north and up, as the sensor matrix does.
        return floatArrayOf(
            right[0], up[0], back[0],
            right[1], up[1], back[1],
            right[2], up[2], back[2]
        )
    }

    private fun toEnu(direction: FloatArray, offsetDegrees: Float): FloatArray {
        val horizontal = hypot(direction[0], direction[2])
        val arBearing = atan2(direction[0], -direction[2])
        val bearing = arBearing - Math.toRadians(offsetDegrees.toDouble()).toFloat()
        return floatArrayOf(
            sin(bearing) * horizontal,
            cos(bearing) * horizontal,
            direction[1]
        )
    }

    private fun rotate(pose: Pose, x: Float, y: Float, z: Float): FloatArray {
        val q = pose.rotationQuaternion
        val qx = q[0]
        val qy = q[1]
        val qz = q[2]
        val qw = q[3]

        val ix = qw * x + qy * z - qz * y
        val iy = qw * y + qz * x - qx * z
        val iz = qw * z + qx * y - qy * x
        val iw = -qx * x - qy * y - qz * z

        return floatArrayOf(
            ix * qw + iw * -qx + iy * -qz - iz * -qy,
            iy * qw + iw * -qy + iz * -qx - ix * -qz,
            iz * qw + iw * -qz + ix * -qy - iy * -qx
        )
    }

    private fun displayRotation(): Int {
        return if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            activity.display?.rotation ?: Surface.ROTATION_0
        } else {
            @Suppress("DEPRECATION")
            activity.windowManager.defaultDisplay.rotation
        }
    }
}
