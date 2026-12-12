package com.dakarmamorten.kargotarayici

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.exifinterface.media.ExifInterface
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import kotlin.math.max

class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var engine: OcrEngine? = null
    private var job: Job? = null
    @Volatile private var cancelled = false

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraUri: Uri? = null
    private var cameraCount = 0

    // Galeriden çoklu seçim (sistem seçicisi: adet sınırı yok)
    private val pickImages = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        if (uris.isNullOrEmpty()) js("KargoOCR_onDone", "0") else processUris(uris)
    }

    // Seri çekim: her fotoğraftan sonra kamera tekrar açılır, geri tuşuyla biter
    private val takePicture = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val u = cameraUri
        if (ok && u != null) {
            cameraCount++
            scope.launch {
                processOne(u, "kamera_$cameraCount", cameraCount, 0)
                launchCamera()
            }
        } else {
            js("KargoOCR_onDone", cameraCount.toString())
        }
    }

    // Siteden dosya kaydetme (rehber yedeği vb.)
    private var pendingSave: String? = null
    private val saveDoc = registerForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        val data = pendingSave; pendingSave = null
        if (uri != null && data != null) {
            try {
                contentResolver.openOutputStream(uri)!!.use { it.write(data.toByteArray(Charsets.UTF_8)) }
                Toast.makeText(this, "Kaydedildi", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) { Toast.makeText(this, "Kaydedilemedi: ${e.message}", Toast.LENGTH_LONG).show() }
        }
    }

    // Sitedeki <input type=file> alanları (SQLite, corrections, rehber yükleme) için
    private val fileChooser = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        fileCallback?.onReceiveValue(uris?.toTypedArray() ?: arrayOf()); fileCallback = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        web.webViewClient = WebViewClient()
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView?, cb: ValueCallback<Array<Uri>>?, params: FileChooserParams?): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = cb
                fileChooser.launch("*/*")
                return true
            }
        }
        web.addJavascriptInterface(Bridge(), "KargoOCRNative")
        web.loadUrl(URL)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })
    }

    inner class Bridge {
        @JavascriptInterface fun version(): String = BuildConfigInfo.version(this@MainActivity)
        @JavascriptInterface fun pickImages() { runOnUiThread { cancelled = false; pickImages.launch("image/*") } }
        @JavascriptInterface fun camera() { runOnUiThread { cancelled = false; cameraCount = 0; launchCamera() } }
        @JavascriptInterface fun cancel() { cancelled = true }
        @JavascriptInterface fun saveFile(name: String, mime: String, content: String) {
            runOnUiThread { pendingSave = content; saveDoc.launch(name) }
        }
    }

    private fun launchCamera() {
        if (cancelled) { js("KargoOCR_onDone", cameraCount.toString()); return }
        val f = File(cacheDir, "kamera").apply { mkdirs() }.let { File(it, "etiket.jpg") }
        val u = FileProvider.getUriForFile(this, "$packageName.files", f)
        cameraUri = u
        takePicture.launch(u)
    }

    private fun ensureEngine(): OcrEngine = engine ?: OcrEngine(applicationContext).also { engine = it }

    private fun processUris(uris: List<Uri>) {
        job?.cancel()
        job = scope.launch {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            js("KargoOCR_onStart", uris.size.toString())
            for ((i, u) in uris.withIndex()) {
                if (cancelled) break
                processOne(u, u.lastPathSegment ?: "foto_$i", i + 1, uris.size)
            }
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            js("KargoOCR_onDone", uris.size.toString())
        }
    }

    private suspend fun processOne(u: Uri, name: String, idx: Int, total: Int) {
        val json = withContext(Dispatchers.Default) {
            try {
                val eng = ensureEngine()
                val t0 = System.currentTimeMillis()
                val bmp = loadBitmap(u)
                val (rot, lines) = eng.ocr(bmp)
                bmp.recycle()
                eng.toJson(name, rot, lines, System.currentTimeMillis() - t0)
            } catch (e: Throwable) {
                JSONObject().put("name", name).put("error", e.toString()).toString()
            }
        }
        js("KargoOCR_onResult", JSONObject.quote(json), idx.toString(), total.toString())
    }

    /** Fotoğrafı EXIF yönüne göre düzeltip uzun kenarı en fazla 2000 px olacak şekilde yükler. */
    private fun loadBitmap(u: Uri): Bitmap {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(u)!!.use { BitmapFactory.decodeStream(it, null, o) }
        var sample = 1
        while (max(o.outWidth, o.outHeight) / (sample * 2) >= MAX_SIDE) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 }
        var b = contentResolver.openInputStream(u)!!.use { BitmapFactory.decodeStream(it, null, opts) }!!
        val s = MAX_SIDE.toFloat() / max(b.width, b.height)
        if (s < 1f) {
            val sc = Bitmap.createScaledBitmap(b, (b.width * s).toInt(), (b.height * s).toInt(), true)
            if (sc !== b) b.recycle(); b = sc
        }
        val deg = try {
            contentResolver.openInputStream(u)!!.use { ExifInterface(it).rotationDegrees }
        } catch (e: Exception) { 0 }
        if (deg != 0) {
            val m = Matrix(); m.postRotate(deg.toFloat())
            val r = Bitmap.createBitmap(b, 0, 0, b.width, b.height, m, true)
            if (r !== b) b.recycle(); b = r
        }
        return b
    }

    private fun js(fn: String, vararg args: String) {
        val call = "window.$fn && window.$fn(${args.joinToString(",")})"
        runOnUiThread { web.evaluateJavascript(call, null) }
    }

    override fun onDestroy() { scope.coroutineContextCancel(); super.onDestroy() }
    private fun CoroutineScope.coroutineContextCancel() { job?.cancel() }

    companion object {
        const val URL = "https://finaltest.dakarmamorten.workers.dev/"
        const val MAX_SIDE = 2000
    }
}

object BuildConfigInfo {
    fun version(a: AppCompatActivity): String = try {
        a.packageManager.getPackageInfo(a.packageName, 0).versionName ?: "?"
    } catch (e: Exception) { "?" }
}
