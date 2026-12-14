package com.luckynate.tricorder

import android.content.Context
import android.opengl.GLES11Ext
import android.opengl.GLES20
import com.google.ar.core.Coordinates2d
import com.google.ar.core.Frame
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

// Draws the ARCore camera picture behind the page.
//
// ARCore owns the camera, so the WebView cannot open a camera stream of its own
// while tracking runs. This renderer copies the camera texture to a full-screen
// quad and maps the quad to the camera image, so what you see is the real
// picture with the real field of view.
class ArBackgroundRenderer {
    private var quadProgram = 0
    private var quadPositionAttrib = -1
    private var quadTexCoordAttrib = -1
    private var quadTexUniform = -1

    private val quadCoords = FloatArray(4 * 3)
    private val quadTexCoords = FloatArray(4 * 2)
    // The same four corners as flat 2D points. ARCore's coordinate transform
    // counts one point every two floats, so the size of this array must be
    // twice the number of corners. The vertex buffer keeps three floats per
    // corner and cannot be given to that call.
    private val quadScreenCoords = floatArrayOf(
        -1.0f, -1.0f,
        1.0f, -1.0f,
        -1.0f, 1.0f,
        1.0f, 1.0f
    )
    private var quadCoordsBuffer: FloatBuffer? = null
    private var quadTexCoordsBuffer: FloatBuffer? = null

    var textureId = -1
        private set

    fun createOnGlThread(context: Context) {
        val vertexSource = readShader(context, R.raw.ar_screenquad_vertex)
        val fragmentSource = readShader(context, R.raw.ar_screenquad_fragment_oes)

        val vertexShader = compileShader(GLES20.GL_VERTEX_SHADER, vertexSource)
        val fragmentShader = compileShader(GLES20.GL_FRAGMENT_SHADER, fragmentSource)

        quadProgram = GLES20.glCreateProgram()
        GLES20.glAttachShader(quadProgram, vertexShader)
        GLES20.glAttachShader(quadProgram, fragmentShader)
        GLES20.glLinkProgram(quadProgram)

        val status = IntArray(1)
        GLES20.glGetProgramiv(quadProgram, GLES20.GL_LINK_STATUS, status, 0)
        if (status[0] != GLES20.GL_TRUE) {
            val log = GLES20.glGetProgramInfoLog(quadProgram)
            GLES20.glDeleteProgram(quadProgram)
            quadProgram = 0
            throw IllegalStateException("AR background program did not link: $log")
        }

        quadPositionAttrib = GLES20.glGetAttribLocation(quadProgram, "a_Position")
        quadTexCoordAttrib = GLES20.glGetAttribLocation(quadProgram, "a_TexCoord")
        quadTexUniform = GLES20.glGetUniformLocation(quadProgram, "s_TextureMap")

        // Two triangles that cover the screen.
        quadCoords[0] = -1.0f; quadCoords[1] = -1.0f; quadCoords[2] = 0.0f
        quadCoords[3] = 1.0f; quadCoords[4] = -1.0f; quadCoords[5] = 0.0f
        quadCoords[6] = -1.0f; quadCoords[7] = 1.0f; quadCoords[8] = 0.0f
        quadCoords[9] = 1.0f; quadCoords[10] = 1.0f; quadCoords[11] = 0.0f

        quadTexCoords[0] = 0.0f; quadTexCoords[1] = 0.0f
        quadTexCoords[2] = 1.0f; quadTexCoords[3] = 0.0f
        quadTexCoords[4] = 0.0f; quadTexCoords[5] = 1.0f
        quadTexCoords[6] = 1.0f; quadTexCoords[7] = 1.0f

        quadCoordsBuffer = toBuffer(quadCoords)
        quadTexCoordsBuffer = toBuffer(quadTexCoords)

        val textures = IntArray(1)
        GLES20.glGenTextures(1, textures, 0)
        textureId = textures[0]
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_WRAP_S,
            GLES20.GL_CLAMP_TO_EDGE
        )
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_WRAP_T,
            GLES20.GL_CLAMP_TO_EDGE
        )
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_MIN_FILTER,
            GLES20.GL_LINEAR
        )
        GLES20.glTexParameteri(
            GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
            GLES20.GL_TEXTURE_MAG_FILTER,
            GLES20.GL_LINEAR
        )
    }

    fun draw(frame: Frame) {
        if (quadProgram == 0 || textureId == -1) return

        val coords = quadCoordsBuffer ?: return
        val texCoords = quadTexCoordsBuffer ?: return

        if (frame.hasDisplayGeometryChanged()) {
            frame.transformCoordinates2d(
                Coordinates2d.OPENGL_NORMALIZED_DEVICE_COORDINATES,
                quadScreenCoords,
                Coordinates2d.TEXTURE_NORMALIZED,
                quadTexCoords
            )
            // The texture corners are new, so the buffer takes them again.
            texCoords.position(0)
            texCoords.put(quadTexCoords)
            texCoords.position(0)
        }

        if (frame.timestamp == 0L) return

        GLES20.glDisable(GLES20.GL_DEPTH_TEST)
        GLES20.glDepthMask(false)
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
        GLES20.glUseProgram(quadProgram)
        GLES20.glUniform1i(quadTexUniform, 0)

        GLES20.glEnableVertexAttribArray(quadPositionAttrib)
        GLES20.glVertexAttribPointer(
            quadPositionAttrib,
            3,
            GLES20.GL_FLOAT,
            false,
            0,
            coords
        )
        GLES20.glEnableVertexAttribArray(quadTexCoordAttrib)
        GLES20.glVertexAttribPointer(
            quadTexCoordAttrib,
            2,
            GLES20.GL_FLOAT,
            false,
            0,
            texCoords
        )

        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)

        GLES20.glDisableVertexAttribArray(quadPositionAttrib)
        GLES20.glDisableVertexAttribArray(quadTexCoordAttrib)
        GLES20.glDepthMask(true)
        GLES20.glEnable(GLES20.GL_DEPTH_TEST)
    }

    private fun readShader(context: Context, resourceId: Int): String {
        return context.resources.openRawResource(resourceId).bufferedReader().use { it.readText() }
    }

    private fun compileShader(type: Int, source: String): Int {
        val shader = GLES20.glCreateShader(type)
        GLES20.glShaderSource(shader, source)
        GLES20.glCompileShader(shader)

        val status = IntArray(1)
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, status, 0)
        if (status[0] != GLES20.GL_TRUE) {
            val log = GLES20.glGetShaderInfoLog(shader)
            GLES20.glDeleteShader(shader)
            throw IllegalStateException("AR background shader did not compile: $log")
        }
        return shader
    }

    private fun toBuffer(values: FloatArray): FloatBuffer {
        val buffer = ByteBuffer
            .allocateDirect(values.size * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer()
        buffer.put(values)
        buffer.position(0)
        return buffer
    }
}
