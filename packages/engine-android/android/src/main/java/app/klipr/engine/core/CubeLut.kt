package app.klipr.engine.core

import java.io.BufferedReader
import java.io.Reader

/** Port of packages/shaders/src/lut.ts (.cube parser). Red changes fastest in [data]. */
class CubeLut(
    val title: String,
    val size: Int,
    val domainMin: FloatArray,
    val domainMax: FloatArray,
    val data: FloatArray,
) {
    class ParseException(message: String) : Exception(message)

    companion object {
        const val MAX_SIZE = 65

        fun parse(reader: Reader): CubeLut {
            var title = ""
            var size = 0
            var domainMin = floatArrayOf(0f, 0f, 0f)
            var domainMax = floatArrayOf(1f, 1f, 1f)
            var data: FloatArray? = null
            var n = 0
            var lineNo = 0
            BufferedReader(reader).useLines { lines ->
                for (rawLine in lines) {
                    lineNo++
                    val raw = rawLine.trim()
                    if (raw.isEmpty() || raw.startsWith("#")) continue
                    val head = raw.split(Regex("\\s+"))[0]
                    val isKeyword = head.matches(Regex("[A-Z_0-9]+")) && !head[0].let { it.isDigit() || it == '-' || it == '+' || it == '.' }
                    if (isKeyword) {
                        val rest = raw.substring(head.length).trim()
                        when (head) {
                            "TITLE" -> title = rest.removePrefix("\"").removeSuffix("\"")
                            "LUT_3D_SIZE" -> {
                                size = rest.toIntOrNull() ?: throw ParseException("line $lineNo: unsupported LUT_3D_SIZE $rest")
                                if (size < 2 || size > MAX_SIZE) throw ParseException("line $lineNo: unsupported LUT_3D_SIZE $rest")
                                data = FloatArray(size * size * size * 3)
                            }
                            "LUT_1D_SIZE" -> throw ParseException("line $lineNo: 1D LUTs are not supported")
                            "DOMAIN_MIN" -> domainMin = triple(rest, lineNo)
                            "DOMAIN_MAX" -> domainMax = triple(rest, lineNo)
                            "LUT_3D_INPUT_RANGE" -> {
                                val p = rest.split(Regex("\\s+")).map { it.toFloatOrNull() }
                                val a = p.getOrNull(0) ?: throw ParseException("line $lineNo: bad LUT_3D_INPUT_RANGE")
                                val b = p.getOrNull(1) ?: throw ParseException("line $lineNo: bad LUT_3D_INPUT_RANGE")
                                domainMin = floatArrayOf(a, a, a)
                                domainMax = floatArrayOf(b, b, b)
                            }
                            else -> Unit // ignored for compatibility
                        }
                        continue
                    }
                    val d = data ?: throw ParseException("line $lineNo: data before LUT_3D_SIZE")
                    if (n >= size * size * size) throw ParseException("line $lineNo: too many data lines")
                    val v = triple(raw, lineNo)
                    d[n * 3] = v[0]
                    d[n * 3 + 1] = v[1]
                    d[n * 3 + 2] = v[2]
                    n++
                }
            }
            val d = data ?: throw ParseException("missing LUT_3D_SIZE")
            if (n != size * size * size) throw ParseException("expected ${size * size * size} entries, got $n")
            for (c in 0 until 3) if (!(domainMax[c] > domainMin[c])) throw ParseException("DOMAIN_MAX must be greater than DOMAIN_MIN")
            return CubeLut(title, size, domainMin, domainMax, d)
        }

        private fun triple(s: String, line: Int): FloatArray {
            val parts = s.split(Regex("\\s+"))
            if (parts.size != 3) throw ParseException("line $line: expected 3 numbers")
            val v = parts.map { it.toFloatOrNull()?.takeIf { f -> f.isFinite() } ?: throw ParseException("line $line: invalid number") }
            return floatArrayOf(v[0], v[1], v[2])
        }
    }
}
