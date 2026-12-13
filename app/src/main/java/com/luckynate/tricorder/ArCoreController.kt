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
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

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
    val posEast: Float,
    val posNorth: Float,
    val posUp: Float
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
    private val headingDegrees: () -> Float?,
    private val onStatus: (String) -> Unit,
    private val onPose: (ArPosePayload) -> Unit,
    private val onTrackingChanged: (Boolean) -> Unit,
    private val onCalibration: (heading: Float, offset: Float) -> Unit
) : GLSurfaceView.Renderer {

    val view = GLSurfaceView(activity)

    private var session: Session? = null
    private var background: ArBackgroundRenderer? = null
    private var running = false
    private var installRequested = false
    private var trackingSent = false
    private var floorY: Float? = null
    private var yawOffsetDegrees: Float? = null
    private var levelPrompted = false
    private var lastSendNanos = 0L

    init {
        view.setEGLContextClientVersion(2)
        view.preserveEGLContextOnPause = true
        view.setRenderer(this)
        view.renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
        view.visibility = View.GONE
        view.setZOrderMediaOverlay(false)
    }

    fun start() {
        if (running) return
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            failStart("Camera permission is needed for AR")
            return
        }

        try {
            when (ArCoreApk.getInstance().requestInstall(activity, !installRequested)) {
                ArCoreApk.InstallStatus.INSTALL_REQUESTED -> {
                    installRequested = true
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

        view.visibility = View.VISIBLE
        view.onResume()
        running = true
        floorY = null
        yawOffsetDegrees = null
        levelPrompted = false
        lastSendNanos = 0L

        // Tell the page that ARCore is running now, not when tracking starts.
        // The page then stops its own camera and shows the AR picture. Before
        // this, a tipped phone left the page waiting for a message that never
        // came.
        if (!trackingSent) {
            trackingSent = true
            onTrackingChanged(true)
        }
    }

    // Tell the page that AR is not running, so it can show its own camera view
    // instead of waiting.
    private fun failStart(message: String) {
        onStatus(message)
        onTrackingChanged(false)
    }

    fun stop() {
        running = false
        view.onPause()
        view.visibility = View.GONE
        try {
            session?.close()
        } catch (_: Exception) {
        }
        session = null
        floorY = null
        yawOffsetDegrees = null
        if (trackingSent) {
            trackingSent = false
            onTrackingChanged(false)
        }
    }

    fun onResume() {
        if (running) view.onResume()
    }

    fun onPause() {
        if (running) view.onPause()
    }

    private fun ensureSession(): Boolean {
        if (session != null) return true
        return try {
            val created = Session(activity)
            val config = Config(created).apply {
                planeFindingMode = Config.PlaneFindingMode.HORIZONTAL
                lightEstimationMode = Config.LightEstimationMode.DISABLED
                focusMode = Config.FocusMode.AUTO
                updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
            }
            created.configure(config)
            session = created
            true
        } catch (error: UnavailableArcoreNotInstalledException) {
            failStart("AR support is not installed")
            false
        } catch (error: UnavailableDeviceNotCompatibleException) {
            failStart("This phone does not support AR")
            false
        } catch (error: UnavailableApkTooOldException) {
            failStart("AR support needs an update")
            false
        } catch (error: UnavailableSdkTooOldException) {
            failStart("AR support needs a newer Android")
            false
        } catch (error: Exception) {
            failStart("AR session failed: ${error.message}")
            false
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
            try {
                current.close()
            } catch (_: Exception) {
            }
            session = null
            failStart("AR camera is not available")
            return
        } catch (_: Exception) {
            return
        }

        renderer.draw(frame)
        publishPose(frame)
    }

    private fun publishPose(frame: Frame) {
        val camera = frame.camera
        // A short loss of tracking is normal. Only "stop" ends AR on the page.
        if (camera.trackingState != TrackingState.TRACKING) return

        val now = System.nanoTime()
        if (now - lastSendNanos < 33_000_000L) return
        lastSendNanos = now

        val pose = camera.displayOrientedPose
        updateFloor(frame)
        val offset = yawOffset(pose) ?: return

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

        // The camera's place in the same east, north, up frame as the markers.
        val translation = pose.translation
        val place = toEnu(floatArrayOf(translation[0], translation[1], translation[2]), offset)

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
                place[2]
            )
        )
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

    // The AR world starts at whatever direction the phone faced. Turn it once,
    // at the start, so its north matches the compass north.
    //
    // The take is made only while the phone is close to level. A compass on a
    // tipped phone reports the top of the phone, not the way the camera looks,
    // so a tipped take turns the whole AR world by the wrong angle.
    private fun yawOffset(pose: Pose): Float? {
        yawOffsetDegrees?.let { return it }
        val heading = headingDegrees()
        val forward = rotate(pose, 0f, 0f, -1f)
        val tipped = kotlin.math.abs(forward[1]) > 0.26f
        if (heading == null || tipped) {
            if (!levelPrompted) {
                levelPrompted = true
                onStatus("Hold the phone level to set the direction")
            }
            return null
        }

        val arBearing = Math.toDegrees(atan2(forward[0], -forward[2]).toDouble()).toFloat()
        val offset = ((arBearing - heading) % 360f + 360f) % 360f
        yawOffsetDegrees = offset
        onCalibration(heading, offset)
        return offset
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
