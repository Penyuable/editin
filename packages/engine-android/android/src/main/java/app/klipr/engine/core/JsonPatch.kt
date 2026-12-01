package app.klipr.engine.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * Applies the patch list produced by @klipr/engine-js toEnginePatches() (Immer patches with
 * add/replace/remove and path segments) to a mutable org.json tree.
 */
object JsonPatch {
    class PatchException(message: String) : Exception(message)

    fun apply(root: JSONObject, patches: JSONArray) {
        for (i in 0 until patches.length()) applyOne(root, patches.getJSONObject(i))
    }

    private fun applyOne(root: JSONObject, p: JSONObject) {
        val op = p.getString("op")
        val path = p.getJSONArray("path")
        if (path.length() == 0) throw PatchException("empty path")
        var parent: Any = root
        for (i in 0 until path.length() - 1) parent = child(parent, path.get(i))
        val key = path.get(path.length() - 1)
        val value = if (p.has("value")) p.get("value") else null
        when (parent) {
            is JSONObject -> {
                val k = key.toString()
                when (op) {
                    "add", "replace" -> parent.put(k, value ?: JSONObject.NULL)
                    "remove" -> parent.remove(k)
                    else -> throw PatchException("unsupported op $op")
                }
            }
            is JSONArray -> {
                if (key.toString() == "length" && op == "replace") {
                    val len = (value as Number).toInt()
                    while (parent.length() > len) parent.remove(parent.length() - 1)
                    return
                }
                val idx = when (key) {
                    is Number -> key.toInt()
                    "-" -> parent.length()
                    else -> key.toString().toIntOrNull() ?: throw PatchException("bad array index $key")
                }
                when (op) {
                    "add" -> insert(parent, idx, value ?: JSONObject.NULL)
                    "replace" -> parent.put(idx, value ?: JSONObject.NULL)
                    "remove" -> parent.remove(idx)
                    else -> throw PatchException("unsupported op $op")
                }
            }
            else -> throw PatchException("path does not resolve to a container")
        }
    }

    private fun child(node: Any, seg: Any): Any = when (node) {
        is JSONObject -> node.opt(seg.toString()) ?: throw PatchException("missing key $seg")
        is JSONArray -> node.opt((seg as? Number)?.toInt() ?: seg.toString().toInt()) ?: throw PatchException("missing index $seg")
        else -> throw PatchException("cannot descend into scalar at $seg")
    }

    /** JSONArray has no insert; rebuild the tail. */
    private fun insert(arr: JSONArray, index: Int, value: Any) {
        if (index < 0 || index > arr.length()) throw PatchException("index $index out of bounds")
        if (index == arr.length()) {
            arr.put(value)
            return
        }
        val tail = (index until arr.length()).map { arr.get(it) }
        for (i in arr.length() - 1 downTo index) arr.remove(i)
        arr.put(value)
        tail.forEach { arr.put(it) }
    }
}
