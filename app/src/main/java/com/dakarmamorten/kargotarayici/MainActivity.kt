package com.dakarmamorten.kargotarayici

import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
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
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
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

    // Galeriden çoklu seçim. Belge seçici kullanılıyor: Android'in fotoğraf seçicisindeki 100 adet sınırı yok.
    private val pickImages = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNullOrEmpty()) js("KargoOCR_onDone", "0") else processUris(uris)
    }

    // Claude için hazırla: seçilen fotoğrafları 1600 px'e küçültüp tek zip yapar
    private val pickForZip = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNullOrEmpty()) js("KargoOCR_onZipDone", "0", "0", "''") else makeZip(uris)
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
        @JavascriptInterface fun pickImages() { runOnUiThread { cancelled = false; pickImages.launch(arrayOf("image/*")) } }
        @JavascriptInterface fun camera() { runOnUiThread { cancelled = false; cameraCount = 0; launchCamera() } }
        @JavascriptInterface fun cancel() { cancelled = true }
        @JavascriptInterface fun claudeZip() { runOnUiThread { cancelled = false; pickForZip.launch(arrayOf("image/*")) } }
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
    private fun loadBitmap(u: Uri, side: Int = MAX_SIDE): Bitmap {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(u)!!.use { BitmapFactory.decodeStream(it, null, o) }
        var sample = 1
        while (max(o.outWidth, o.outHeight) / (sample * 2) >= side) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 }
        var b = contentResolver.openInputStream(u)!!.use { BitmapFactory.decodeStream(it, null, opts) }!!
        val s = side.toFloat() / max(b.width, b.height)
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

    private fun makeZip(uris: List<Uri>) {
        job?.cancel()
        job = scope.launch {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            js("KargoOCR_onZipStart", uris.size.toString())
            val ad = "etiketler_" + SimpleDateFormat("yyyyMMdd_HHmm", Locale.US).format(Date()) + ".zip"
            val dir = File(cacheDir, "zip").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
            val out = File(dir, ad)
            var n = 0
            withContext(Dispatchers.Default) {
                ZipOutputStream(out.outputStream().buffered()).use { zip ->
                    for ((i, u) in uris.withIndex()) {
                        if (cancelled) break
                        try {
                            val b = loadBitmap(u, ZIP_SIDE)
                            zip.putNextEntry(ZipEntry("etiket_%03d.jpg".format(i + 1)))
                            b.compress(Bitmap.CompressFormat.JPEG, 80, zip)
                            zip.closeEntry(); b.recycle(); n++
                        } catch (e: Throwable) { /* okunamayan dosyayı atla */ }
                        js("KargoOCR_onZipProgress", (i + 1).toString(), uris.size.toString())
                    }
                }
            }
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            if (cancelled || n == 0) { out.delete(); js("KargoOCR_onZipDone", "0", "0", "''"); return@launch }
            val mb = "%.1f".format(Locale.US, out.length() / 1e6)
            val indirilen = withContext(Dispatchers.IO) { copyToDownloads(out) }
            js("KargoOCR_onZipDone", n.toString(), mb, JSONObject.quote(if (indirilen) "İndirilenler/$ad" else ad))
            val u = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", out)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "application/zip"
                putExtra(Intent.EXTRA_STREAM, u)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(send, "Zip'i Claude'a gönder"))
        }
    }

    /** Android 10+ için zip'in bir kopyasını İndirilenler klasörüne koyar. */
    private fun copyToDownloads(f: File): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val v = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, f.name)
                put(MediaStore.Downloads.MIME_TYPE, "application/zip")
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            }
            val u = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v)!!
            contentResolver.openOutputStream(u)!!.use { o -> f.inputStream().use { it.copyTo(o) } }
            true
        } else false
    } catch (e: Exception) { false }

    private fun js(fn: String, vararg args: String) {
        val call = "window.$fn && window.$fn(${args.joinToString(",")})"
        runOnUiThread { web.evaluateJavascript(call, null) }
    }

    override fun onDestroy() { scope.coroutineContextCancel(); super.onDestroy() }
    private fun CoroutineScope.coroutineContextCancel() { job?.cancel() }

    companion object {
        const val URL = "https://finaltest.dakarmamorten.workers.dev/"
        const val MAX_SIDE = 2000
        const val ZIP_SIDE = 1600
    }
}

object BuildConfigInfo {
    fun version(a: AppCompatActivity): String = try {
        a.packageManager.getPackageInfo(a.packageName, 0).versionName ?: "?"
    } catch (e: Exception) { "?" }
}
