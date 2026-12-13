package com.dakarmamorten.kargotarayici

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import org.json.JSONArray
import org.json.JSONObject
import java.nio.FloatBuffer
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * PaddleOCR (PP-OCRv3) – ONNX Runtime ile telefonda çalışan sade boru hattı.
 * Python referansı (ref_ocr/simple.py) ile birebir aynı adımlar:
 * tespit (det) → satır kırpma → yön (cls) → tanıma (rec, CTC).
 */
class OcrEngine(ctx: Context) {
    private val env = OrtEnvironment.getEnvironment()
    private val det: OrtSession
    private val cls: OrtSession
    private val rec: OrtSession
    private val chars: List<String>

    init {
        val opts = OrtSession.SessionOptions().apply {
            setIntraOpNumThreads(max(2, min(4, Runtime.getRuntime().availableProcessors())))
            setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
        }
        fun load(name: String) = env.createSession(ctx.assets.open(name).use { it.readBytes() }, opts)
        det = load("ch_PP-OCRv3_det_infer.onnx")
        cls = load("ch_ppocr_mobile_v2.0_cls_infer.onnx")
        rec = load("ch_PP-OCRv3_rec_infer.onnx")
        val keys = ctx.assets.open("keys.txt").bufferedReader(Charsets.UTF_8).readLines()
        chars = listOf("") + keys + listOf(" ")
    }

    data class Box(val x0: Float, val y0: Float, val x1: Float, val y1: Float,
                   val cx: Float = 0f, val cy: Float = 0f, val rw: Float = 0f, val rh: Float = 0f, val theta: Double = 0.0)
    data class Line(val box: Box, val text: String, val conf: Float)

    // ---------- yardımcılar ----------
    private fun pixels(b: Bitmap): IntArray {
        val a = IntArray(b.width * b.height); b.getPixels(a, 0, b.width, 0, 0, b.width, b.height); return a
    }

    private fun rotate(b: Bitmap, deg: Float): Bitmap {
        val m = Matrix(); m.postRotate(deg)
        return Bitmap.createBitmap(b, 0, 0, b.width, b.height, m, true)
    }

    // ---------- tespit ----------
    private fun detect(img: Bitmap): List<Box> {
        val W = img.width; val H = img.height
        val s = min(1f, DET_MAX / max(W, H).toFloat())
        val w = max(32, (W * s / 32f).roundToInt() * 32)
        val h = max(32, (H * s / 32f).roundToInt() * 32)
        val sc = Bitmap.createScaledBitmap(img, w, h, true)
        val px = pixels(sc); if (sc !== img) sc.recycle()
        val plane = w * h
        val buf = FloatArray(3 * plane)
        for (i in 0 until plane) {
            val c = px[i]
            val r = (c shr 16 and 0xFF) / 255f; val g = (c shr 8 and 0xFF) / 255f; val bl = (c and 0xFF) / 255f
            buf[i] = (bl - 0.485f) / 0.229f            // BGR sırası (Paddle)
            buf[plane + i] = (g - 0.456f) / 0.224f
            buf[2 * plane + i] = (r - 0.406f) / 0.225f
        }
        val prob: FloatArray
        OnnxTensor.createTensor(env, FloatBuffer.wrap(buf), longArrayOf(1, 3, h.toLong(), w.toLong())).use { t ->
            det.run(mapOf(det.inputNames.first() to t)).use { out ->
                val o = out.get(0) as OnnxTensor
                val fb = o.floatBuffer; prob = FloatArray(fb.remaining()); fb.get(prob)
            }
        }
        // eşik + 2x2 genişletme
        val m = BooleanArray(plane) { prob[it] > 0.3f }
        val d = BooleanArray(plane)
        for (y in 0 until h) for (x in 0 until w) {
            val i = y * w + x
            d[i] = m[i] || (y > 0 && m[i - w]) || (x > 0 && m[i - 1]) || (y > 0 && x > 0 && m[i - w - 1])
        }
        // bağlı bileşenler (4-komşuluk)
        val seen = BooleanArray(plane)
        val stack = IntArray(plane)
        val boxes = ArrayList<Box>()
        for (start in 0 until plane) {
            if (!d[start] || seen[start]) continue
            var sp = 0; stack[sp++] = start; seen[start] = true
            var x0 = w; var y0 = h; var x1 = -1; var y1 = -1
            var compSum = 0.0; var compN = 0
            var sX = 0.0; var sY = 0.0; var sXX = 0.0; var sYY = 0.0; var sXY = 0.0
            val sxf = W.toDouble() / w; val syf = H.toDouble() / h
            while (sp > 0) {
                val i = stack[--sp]; val x = i % w; val y = i / w
                compSum += prob[i]; compN++
                val X = (x + 0.5) * sxf; val Y = (y + 0.5) * syf
                sX += X; sY += Y; sXX += X * X; sYY += Y * Y; sXY += X * Y
                if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
                if (x > 0 && d[i - 1] && !seen[i - 1]) { seen[i - 1] = true; stack[sp++] = i - 1 }
                if (x < w - 1 && d[i + 1] && !seen[i + 1]) { seen[i + 1] = true; stack[sp++] = i + 1 }
                if (y > 0 && d[i - w] && !seen[i - w]) { seen[i - w] = true; stack[sp++] = i - w }
                if (y < h - 1 && d[i + w] && !seen[i + w]) { seen[i + w] = true; stack[sp++] = i + w }
            }
            x1 += 1; y1 += 1                                   // [x0,x1) aralığı
            val bw = x1 - x0; val bh = y1 - y0
            if (min(bw, bh) < 3) continue
            // skor = bileşenin kendi piksellerinin ortalaması (eğik satırlar elenmesin)
            if (compSum / compN < 0.5) continue
            // satırın eğimi: bileşen piksellerinin kovaryansı
            val mx = sX / compN; val my = sY / compN
            val cxx = sXX / compN - mx * mx; val cyy = sYY / compN - my * my; val cxy = sXY / compN - mx * my
            val th = 0.5 * Math.atan2(2 * cxy, cxx - cyy)
            val ct = Math.cos(th); val st = Math.sin(th)
            // uzunluk/kalınlık: köşelerin eksenlere izdüşümü yerine bileşen kutusunun döndürülmüş yaklaşık boyu
            var uMin = Double.MAX_VALUE; var uMax = -Double.MAX_VALUE; var vMin = Double.MAX_VALUE; var vMax = -Double.MAX_VALUE
            for (yy in y0 until y1) for (xx in x0 until x1) {
                val ii = yy * w + xx
                if (!d[ii]) continue
                val X = (xx + 0.5) * sxf - mx; val Y = (yy + 0.5) * syf - my
                val u = X * ct + Y * st; val v = -X * st + Y * ct
                if (u < uMin) uMin = u; if (u > uMax) uMax = u; if (v < vMin) vMin = v; if (v > vMax) vMax = v
            }
            val L = uMax - uMin + sxf; val T = vMax - vMin + syf
            val du = L * T * 1.6 / (2 * (L + T))
            val dd = bw * bh * 1.6f / (2f * (bw + bh))
            val X0 = max(0f, (x0 - dd) * W / w); val X1 = min(W.toFloat(), (x1 + dd) * W / w)
            val Y0 = max(0f, (y0 - dd) * H / h); val Y1 = min(H.toFloat(), (y1 + dd) * H / h)
            if (X1 - X0 < 4 || Y1 - Y0 < 4) continue
            boxes.add(Box(X0, Y0, X1, Y1, mx.toFloat(), my.toFloat(), (L + 2 * du).toFloat(), (T + 2 * du).toFloat(), th))
        }
        return boxes
    }

    // ---------- tanıma ----------
    private fun prep(crop: Bitmap, H: Int, Wt: Int): FloatArray {
        val r = crop.width.toFloat() / crop.height
        val rw = min(Wt, ceil(H * r).toInt()).coerceAtLeast(1)
        val sc = Bitmap.createScaledBitmap(crop, rw, H, true)
        val px = pixels(sc); if (sc !== crop) sc.recycle()
        val plane = H * Wt
        val out = FloatArray(3 * plane)                       // dolgu = 0
        for (y in 0 until H) for (x in 0 until rw) {
            val c = px[y * rw + x]; val o = y * Wt + x
            out[o] = ((c and 0xFF) / 255f - 0.5f) / 0.5f                     // B
            out[plane + o] = ((c shr 8 and 0xFF) / 255f - 0.5f) / 0.5f       // G
            out[2 * plane + o] = ((c shr 16 and 0xFF) / 255f - 0.5f) / 0.5f  // R
        }
        return out
    }

    private fun recog(crop0: Bitmap): Pair<String, Float> {
        var crop = crop0
        if (crop.height > crop.width * 1.5f) crop = rotate(crop, -90f)   // PIL rotate(90) = saat yönü tersine
        val c = OnnxTensor.createTensor(env, FloatBuffer.wrap(prep(crop, 48, 192)), longArrayOf(1, 3, 48, 192)).use { t ->
            cls.run(mapOf(cls.inputNames.first() to t)).use { o ->
                val fb = (o.get(0) as OnnxTensor).floatBuffer; FloatArray(fb.remaining()).also { fb.get(it) }
            }
        }
        if (c[1] > c[0] && c[1] > 0.9f) crop = rotate(crop, 180f)
        val Wt = max(320, ceil(48f * crop.width / crop.height).toInt())
        val T: Int; val C: Int; val p: FloatArray
        OnnxTensor.createTensor(env, FloatBuffer.wrap(prep(crop, 48, Wt)), longArrayOf(1, 3, 48, Wt.toLong())).use { t ->
            rec.run(mapOf(rec.inputNames.first() to t)).use { o ->
                val ot = o.get(0) as OnnxTensor
                val shape = ot.info.shape; T = shape[1].toInt(); C = shape[2].toInt()
                val fb = ot.floatBuffer; p = FloatArray(fb.remaining()); fb.get(p)
            }
        }
        val sb = StringBuilder(); var confSum = 0f; var n = 0; var prev = -1
        for (t in 0 until T) {
            var bi = 0; var bv = -1f; val base = t * C
            for (k in 0 until C) { val v = p[base + k]; if (v > bv) { bv = v; bi = k } }
            if (bi != prev && bi != 0 && bi < chars.size) { sb.append(chars[bi]); confSum += bv; n++ }
            prev = bi
        }
        return sb.toString() to (if (n > 0) confSum / n else 0f)
    }

    /** Eğik satırı düzleştirip kırpar; eğim küçükse null (düz kırpma kullanılır). */
    private fun cropLine(img: Bitmap, b: Box): Bitmap? {
        val deg = Math.toDegrees(b.theta)
        if (Math.abs(deg) < 1.0 || b.rw < b.rh * 2 || Math.abs(deg) > 30) return null
        val outW = b.rw.toInt().coerceAtLeast(4); val outH = b.rh.toInt().coerceAtLeast(4)
        val out = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        val cv = android.graphics.Canvas(out)
        cv.drawColor(android.graphics.Color.BLACK)
        val m = Matrix()
        // satır merkezini çıktının merkezine taşı, -eğim kadar döndür
        m.postTranslate(-b.cx, -b.cy)
        m.postRotate((-deg).toFloat())
        m.postTranslate(outW / 2f, outH / 2f)
        cv.drawBitmap(img, m, android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG))
        return out
    }

    private fun ocrOnce(img: Bitmap): List<Line> {
        val out = ArrayList<Line>()
        for (b in detect(img)) {
            val x = b.x0.toInt(); val y = b.y0.toInt()
            val cw = (b.x1.toInt() - x).coerceAtMost(img.width - x); val ch = (b.y1.toInt() - y).coerceAtMost(img.height - y)
            if (cw < 2 || ch < 2) continue
            val crop = cropLine(img, b) ?: Bitmap.createBitmap(img, x, y, cw, ch)
            val (t, c) = recog(crop)
            if (c >= 0.5f && t.isNotBlank()) out.add(Line(b, t, c))
        }
        return out
    }

    /** Görüntüyü okur; yan duran etiketi kendisi döndürür. */
    fun ocr(img: Bitmap): Pair<Int, List<Line>> {
        val boxes = detect(img)
        fun big(b: Box) = max(b.x1 - b.x0, b.y1 - b.y0) > 40
        val tall = boxes.count { (it.y1 - it.y0) > (it.x1 - it.x0) * 1.2f && big(it) }
        val wide = boxes.count { (it.x1 - it.x0) > (it.y1 - it.y0) * 1.2f && big(it) }
        if (tall > wide) {
            var best: Triple<Float, Int, List<Line>>? = null
            for (deg in intArrayOf(90, -90)) {
                val r = rotate(img, deg.toFloat())
                val lines = ocrOnce(r); r.recycle()
                val s = lines.sumOf { (it.text.length * it.conf).toDouble() }.toFloat()
                if (best == null || s > best.first) best = Triple(s, deg, lines)
            }
            return best!!.second to best.third
        }
        return 0 to ocrOnce(img)
    }

    fun toJson(name: String, rot: Int, lines: List<Line>, ms: Long): String {
        val arr = JSONArray()
        for (l in lines) {
            val b = l.box
            arr.put(JSONArray().apply {
                put(JSONArray("[[${b.x0},${b.y0}],[${b.x1},${b.y0}],[${b.x1},${b.y1}],[${b.x0},${b.y1}]]"))
                put(l.text); put(l.conf.toDouble())
            })
        }
        return JSONObject().put("name", name).put("rot", rot).put("ms", ms).put("lines", arr).toString()
    }

    companion object { const val DET_MAX = 960f }
}
