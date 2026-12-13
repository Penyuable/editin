package app.klipr.engine.render

import android.graphics.Bitmap
import android.graphics.Matrix
import android.opengl.EGL14
import android.opengl.GLES30
import android.opengl.GLUtils
import android.util.Half
import app.klipr.engine.core.CubeLut
import app.klipr.engine.gl.GeneratedShaders
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.ShortBuffer

class GlException(message: String) : RuntimeException(message)

/** A compiled KSL program (see packages/shaders). */
class KslProgram(val name: String, val id: Int, private val samplerLocs: IntArray, private val uLoc: Int, val uniformVec4s: Int) {
    /** Draw a fullscreen triangle into the currently bound framebuffer. */
    fun draw(textures: IntArray, textureTargets: IntArray, uniforms: FloatArray) {
        GLES30.glUseProgram(id)
        for (i in textures.indices) {
            GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + i)
            GLES30.glBindTexture(textureTargets[i], textures[i])
            if (samplerLocs[i] >= 0) GLES30.glUniform1i(samplerLocs[i], i)
        }
        if (uLoc >= 0 && uniformVec4s > 0) GLES30.glUniform4fv(uLoc, uniformVec4s, uniforms, 0)
        GlKit.bindEmptyVao()
        GLES30.glDrawArrays(GLES30.GL_TRIANGLES, 0, 3)
        // Media3 draws with client-side vertex arrays, which GLES 3 only allows while VAO 0 is
        // bound: leaving our VAO bound makes Media3's next draw fail with GL_INVALID_OPERATION.
        GLES30.glBindVertexArray(0)
        GlKit.check("draw $name")
    }
}

object GlKit {
    // Programs are per EGL context; Media3 may use several (shared) contexts.
    private val programs = HashMap<Long, HashMap<String, KslProgram>>()
    private val vaos = HashMap<Long, Int>()
    private val owners = HashMap<Long, Int>()

    private fun ctxKey(): Long = EGL14.eglGetCurrentContext().nativeHandle

    /** Effects sharing a context also share programs. Drop the cache before that context dies:
     * EGL may reuse its handle for a new player, where the old GL object ids are invalid. */
    fun retainCurrentContext() {
        val key = ctxKey()
        synchronized(owners) { owners[key] = (owners[key] ?: 0) + 1 }
    }

    fun releaseContextOwner() {
        val key = ctxKey()
        val last = synchronized(owners) {
            val remaining = (owners[key] ?: error("unowned GL context")) - 1
            if (remaining == 0) owners.remove(key) else owners[key] = remaining
            remaining == 0
        }
        if (last) releaseCurrentContext()
    }

    fun program(name: String): KslProgram {
        val key = ctxKey()
        val cache = synchronized(programs) { programs.getOrPut(key) { HashMap() } }
        cache[name]?.let { return it }
        val frag = GeneratedShaders.FRAGMENTS[name] ?: throw GlException("unknown program $name")
        val vs = compile(GLES30.GL_VERTEX_SHADER, GeneratedShaders.VERTEX, "kl.vert")
        val fs = compile(GLES30.GL_FRAGMENT_SHADER, frag, name)
        val id = GLES30.glCreateProgram()
        GLES30.glAttachShader(id, vs)
        GLES30.glAttachShader(id, fs)
        GLES30.glLinkProgram(id)
        val ok = IntArray(1)
        GLES30.glGetProgramiv(id, GLES30.GL_LINK_STATUS, ok, 0)
        GLES30.glDeleteShader(vs)
        GLES30.glDeleteShader(fs)
        if (ok[0] == 0) {
            val log = GLES30.glGetProgramInfoLog(id)
            GLES30.glDeleteProgram(id)
            throw GlException("link $name: $log")
        }
        val samplers = GeneratedShaders.TEXTURES[name]!!.map { GLES30.glGetUniformLocation(id, it) }.toIntArray()
        val p = KslProgram(name, id, samplers, GLES30.glGetUniformLocation(id, "u"), GeneratedShaders.UNIFORM_VEC4S[name]!!)
        cache[name] = p
        return p
    }

    /** GLES 3.0 draws without attributes still need a bound VAO on some drivers. */
    fun bindEmptyVao() {
        val key = ctxKey()
        val vao = synchronized(vaos) {
            vaos.getOrPut(key) {
                val v = IntArray(1)
                GLES30.glGenVertexArrays(1, v, 0)
                v[0]
            }
        }
        GLES30.glBindVertexArray(vao)
    }

    /** Release everything owned by the current context (call before the context dies, WARN-11). */
    fun releaseCurrentContext() {
        val key = ctxKey()
        synchronized(programs) { programs.remove(key) }?.values?.forEach { GLES30.glDeleteProgram(it.id) }
        synchronized(vaos) { vaos.remove(key) }?.let { GLES30.glDeleteVertexArrays(1, intArrayOf(it), 0) }
    }

    private fun compile(type: Int, src: String, name: String): Int {
        val s = GLES30.glCreateShader(type)
        GLES30.glShaderSource(s, src)
        GLES30.glCompileShader(s)
        val ok = IntArray(1)
        GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, ok, 0)
        if (ok[0] == 0) {
            val log = GLES30.glGetShaderInfoLog(s)
            GLES30.glDeleteShader(s)
            throw GlException("compile $name: $log")
        }
        return s
    }

    fun check(op: String) {
        val e = GLES30.glGetError()
        if (e != GLES30.GL_NO_ERROR) throw GlException("$op: GL error 0x${Integer.toHexString(e)}")
    }

    fun currentFramebuffer(): Int {
        val v = IntArray(1)
        GLES30.glGetIntegerv(GLES30.GL_FRAMEBUFFER_BINDING, v, 0)
        return v[0]
    }

    fun bindTarget(fbo: Int, width: Int, height: Int) {
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, fbo)
        GLES30.glViewport(0, 0, width, height)
        GLES30.glDisable(GLES30.GL_BLEND)
        GLES30.glDisable(GLES30.GL_DEPTH_TEST)
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST)
    }

    fun newTexture2D(width: Int, height: Int, internal: Int = GLES30.GL_RGBA8, format: Int = GLES30.GL_RGBA, type: Int = GLES30.GL_UNSIGNED_BYTE, data: java.nio.Buffer? = null): Int {
        val t = IntArray(1)
        GLES30.glGenTextures(1, t, 0)
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t[0])
        GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, internal, width, height, 0, format, type, data)
        setParams(GLES30.GL_TEXTURE_2D)
        check("newTexture2D")
        return t[0]
    }

    private fun setParams(target: Int) {
        GLES30.glTexParameteri(target, GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_LINEAR)
        GLES30.glTexParameteri(target, GLES30.GL_TEXTURE_MAG_FILTER, GLES30.GL_LINEAR)
        GLES30.glTexParameteri(target, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE)
        GLES30.glTexParameteri(target, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE)
        if (target == GLES30.GL_TEXTURE_3D) GLES30.glTexParameteri(target, GLES30.GL_TEXTURE_WRAP_R, GLES30.GL_CLAMP_TO_EDGE)
    }

    /** Opaque 1x1 white (transition coverage) */
    fun whiteTexture(): Int = newTexture2D(1, 1, data = ByteBuffer.allocateDirect(4).put(byteArrayOf(-1, -1, -1, -1)).also { it.flip() })

    fun deleteTexture(id: Int) {
        if (id != 0) GLES30.glDeleteTextures(1, intArrayOf(id), 0)
    }

    private fun halfBuffer(values: FloatArray): ShortBuffer {
        val b = ByteBuffer.allocateDirect(values.size * 2).order(ByteOrder.nativeOrder()).asShortBuffer()
        for (v in values) b.put(Half.toHalf(v))
        b.flip()
        return b
    }

    /** 256x1 RGBA16F curve texture from interleaved RGBA floats. */
    fun curveTexture(rgba: FloatArray): Int =
        newTexture2D(rgba.size / 4, 1, GLES30.GL_RGBA16F, GLES30.GL_RGBA, GLES30.GL_HALF_FLOAT, halfBuffer(rgba))

    /** size³ RGBA16F 3D texture (linear filtering is supported for 16F in GLES 3.0). */
    fun lutTexture(lut: CubeLut): Int {
        val n = lut.size
        val rgba = FloatArray(n * n * n * 4)
        for (i in 0 until n * n * n) {
            rgba[i * 4] = lut.data[i * 3]
            rgba[i * 4 + 1] = lut.data[i * 3 + 1]
            rgba[i * 4 + 2] = lut.data[i * 3 + 2]
            rgba[i * 4 + 3] = 1f
        }
        val t = IntArray(1)
        GLES30.glGenTextures(1, t, 0)
        GLES30.glBindTexture(GLES30.GL_TEXTURE_3D, t[0])
        GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 2)
        GLES30.glTexImage3D(GLES30.GL_TEXTURE_3D, 0, GLES30.GL_RGBA16F, n, n, n, 0, GLES30.GL_RGBA, GLES30.GL_HALF_FLOAT, halfBuffer(rgba))
        GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 4)
        setParams(GLES30.GL_TEXTURE_3D)
        check("lutTexture")
        return t[0]
    }

    /** Dummy 1x1x1 3D texture bound when no LUT is active (samplers must be complete). */
    fun emptyLut(): Int = lutTexture(CubeLut("", 2, floatArrayOf(0f, 0f, 0f), floatArrayOf(1f, 1f, 1f), FloatArray(24)))

    /**
     * Upload a bitmap so that row 0 of the texture is the BOTTOM of the image (GL/KSL convention);
     * Android bitmaps are top-down, so the bitmap is flipped first.
     */
    fun bitmapTexture(bitmap: Bitmap): Int {
        val flipped = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply { preScale(1f, -1f) }, false)
        val t = IntArray(1)
        GLES30.glGenTextures(1, t, 0)
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t[0])
        GLUtils.texImage2D(GLES30.GL_TEXTURE_2D, 0, flipped, 0)
        setParams(GLES30.GL_TEXTURE_2D)
        if (flipped !== bitmap) flipped.recycle()
        check("bitmapTexture")
        return t[0]
    }
}

/** Render target (texture + framebuffer) of a fixed size. */
class RenderTarget(val width: Int, val height: Int) {
    val texture: Int = GlKit.newTexture2D(width, height)
    val fbo: Int

    init {
        val f = IntArray(1)
        GLES30.glGenFramebuffers(1, f, 0)
        fbo = f[0]
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, fbo)
        GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, texture, 0)
        val status = GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER)
        if (status != GLES30.GL_FRAMEBUFFER_COMPLETE) throw GlException("framebuffer incomplete 0x${Integer.toHexString(status)}")
    }

    fun bind() = GlKit.bindTarget(fbo, width, height)

    fun release() {
        GLES30.glDeleteFramebuffers(1, intArrayOf(fbo), 0)
        GlKit.deleteTexture(texture)
    }
}
