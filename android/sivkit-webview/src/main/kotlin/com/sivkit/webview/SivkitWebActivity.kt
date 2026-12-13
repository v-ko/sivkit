package com.sivkit.webview

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Lean Android WebView host activity replacing Capacitor.
 *
 * Serves bundled web assets exclusively from `assets/<webAssetsDir>/` on a reserved
 * packaged origin (`https://localhost/` by default, preserving localStorage/Cache origins),
 * wires the [SivkitBridge] WebMessage channel, handles runtime WebRTC permissions,
 * validated gallery/camera `<input type="file">`, safe-area/IME insets, and Android Back.
 *
 * Host activities should declare `android:windowSoftInputMode="adjustResize"` in their
 * manifest for consistent IME inset behavior on API 26–29 as well as edge-to-edge API 30+.
 */
abstract class SivkitWebActivity : AppCompatActivity(), SivkitHost {
    protected open val webDomain: String = "localhost"
    protected open val webAssetsDir: String = "web"
    protected open val backgroundColor: Int = Color.parseColor("#111318")

    protected val allowedOrigin: String
        get() = "https://${webDomain.lowercase(Locale.ROOT)}"

    override val activity: ComponentActivity
        get() = this

    override val context: Context
        get() = applicationContext

    override val isBridgeReady: Boolean
        get() = ::bridge.isInitialized && bridge.isReady

    protected lateinit var webView: WebView
        private set

    private lateinit var rootContainer: FrameLayout
    private lateinit var bridge: SivkitBridge
    private lateinit var assetLoader: WebViewAssetLoader

    // Monotonic document generation to invalidate stale WebRTC/file requests across navigations.
    private var docGeneration: Int = 0

    // Serialized runtime permission launcher so concurrent callers never clobber callbacks.
    private data class QueuedPermission(
        val permissions: Array<String>,
        val tag: Any?,
        val callback: (Map<String, Boolean>) -> Unit,
    )
    private val permissionQueue = ArrayDeque<QueuedPermission>()
    private var activePermission: QueuedPermission? = null
    private lateinit var permissionLauncher: ActivityResultLauncher<Array<String>>

    // Activity result launcher for `<input type="file">` (gallery & camera capture).
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCaptureUri: Uri? = null
    private var pendingCaptureFile: File? = null
    private var fileChooserDocGen: Int = -1
    private lateinit var fileChooserLauncher: ActivityResultLauncher<Intent>

    private var lastInsetsCss: String = ""
    private var destroyed: Boolean = false
    private var webViewDestroyed: Boolean = false

    /** Override in subclasses to attach app-specific [SivkitPlugin]s. */
    protected open fun createPlugins(): List<SivkitPlugin> = emptyList()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        sweepStaleCaptures()

        permissionLauncher = registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions(),
        ) { results ->
            val current = activePermission
            activePermission = null
            current?.callback?.invoke(results)
            pumpPermissionQueue()
        }

        fileChooserLauncher = registerForActivityResult(
            ActivityResultContracts.StartActivityForResult(),
        ) { result ->
            val callback = pendingFileCallback
            val captureUri = pendingCaptureUri
            val captureFile = pendingCaptureFile
            val launchedGen = fileChooserDocGen
            pendingFileCallback = null
            pendingCaptureUri = null
            pendingCaptureFile = null
            fileChooserDocGen = -1
            if (callback == null) {
                captureFile?.delete()
                return@registerForActivityResult
            }
            if (destroyed || launchedGen != docGeneration) {
                captureFile?.delete()
                callback.onReceiveValue(null)
                return@registerForActivityResult
            }

            if (captureUri != null) {
                if (result.resultCode == Activity.RESULT_OK && captureFile != null && captureFile.length() > 0) {
                    callback.onReceiveValue(arrayOf(captureUri))
                } else {
                    captureFile?.delete()
                    callback.onReceiveValue(null)
                }
                return@registerForActivityResult
            }

            val rawUris = extractPickerUris(result.resultCode, result.data)
            val validated = rawUris?.filter { isSafeExternalPickerUri(it) }?.toTypedArray()
            callback.onReceiveValue(if (validated != null && validated.isNotEmpty()) validated else null)
        }

        WindowCompat.setDecorFitsSystemWindows(window, false)

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(backgroundColor)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        webView = WebView(this).apply {
            setBackgroundColor(backgroundColor)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        rootContainer.addView(webView)
        setContentView(rootContainer)

        setupWindowInsets()
        ViewCompat.requestApplyInsets(rootContainer)

        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        WebView.setWebContentsDebuggingEnabled(isDebuggable)

        assetLoader = WebViewAssetLoader.Builder()
            .setDomain(webDomain.lowercase(Locale.ROOT))
            .addPathHandler("/", WebAssetsPathHandler(this, webAssetsDir))
            .build()

        configureWebView(webView)

        bridge = SivkitBridge(allowedOrigin, this)
        bridge.register(SivkitNavPlugin())
        bridge.register(SivkitLifecyclePlugin())
        for (plugin in createPlugins()) {
            bridge.register(plugin)
        }
        bridge.attachTo(webView)

        webView.loadUrl("$allowedOrigin/")
    }

    override fun onStart() {
        super.onStart()
        for (plugin in bridge.registeredPlugins()) plugin.onStart()
    }

    override fun onStop() {
        for (plugin in bridge.registeredPlugins()) plugin.onStop()
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        for (plugin in bridge.registeredPlugins()) plugin.onNewIntent(intent)
    }

    override fun onDestroy() {
        destroyed = true
        docGeneration++
        cancelPendingFileChooser()
        permissionQueue.clear()
        activePermission = null
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer, null)
        for (plugin in bridge.registeredPlugins()) plugin.onDestroy()
        bridge.clearReplyProxy()
        destroyWebViewSafely()
        super.onDestroy()
    }

    override fun emit(plugin: String, event: String, data: Map<String, Any?>) {
        bridge.emit(plugin, event, data)
    }

    override fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    override fun requestPermissions(
        permissions: Array<String>,
        callback: (Map<String, Boolean>) -> Unit,
    ) {
        enqueuePermissions(permissions, tag = null, callback = callback)
    }

    override fun runOnUiThread(block: () -> Unit) {
        super.runOnUiThread(block)
    }

    override fun setRendererKeepAlive(keepAlive: Boolean) {
        runOnUiThread {
            if (destroyed || webViewDestroyed || !::webView.isInitialized) return@runOnUiThread
            if (keepAlive) {
                webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            } else {
                webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true)
            }
        }
    }

    private fun enqueuePermissions(
        permissions: Array<String>,
        tag: Any?,
        callback: (Map<String, Boolean>) -> Unit,
    ) {
        runOnUiThread {
            if (destroyed) {
                callback(permissions.associateWith { false })
                return@runOnUiThread
            }
            if (permissions.all { hasPermission(it) }) {
                callback(permissions.associateWith { true })
                return@runOnUiThread
            }
            permissionQueue.addLast(QueuedPermission(permissions, tag, callback))
            pumpPermissionQueue()
        }
    }

    private fun cancelQueuedPermissionsByTag(tag: Any) {
        runOnUiThread {
            val iter = permissionQueue.iterator()
            while (iter.hasNext()) {
                if (iter.next().tag === tag) iter.remove()
            }
        }
    }

    private fun pumpPermissionQueue() {
        if (destroyed || activePermission != null) return
        val next = permissionQueue.removeFirstOrNull() ?: return
        activePermission = next
        permissionLauncher.launch(next.permissions)
    }

    private fun isAllowedOrigin(uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        val host = uri.host?.lowercase(Locale.ROOT) ?: return false
        val port = uri.port
        return scheme == "https" && host == webDomain.lowercase(Locale.ROOT) && (port == -1 || port == 443)
    }

    private fun setupWindowInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val sysBars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
            val imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime())
            view.setPadding(0, 0, 0, if (imeVisible) ime.bottom else 0)

            val density = resources.displayMetrics.density
            val topDp = sysBars.top / density
            val bottomDp = if (imeVisible) 0f else (sysBars.bottom / density)
            val leftDp = sysBars.left / density
            val rightDp = sysBars.right / density

            val css = """
                (function(){
                  var s = document.documentElement && document.documentElement.style;
                  if (!s) return;
                  s.setProperty('--safe-area-inset-top', '${topDp}px');
                  s.setProperty('--safe-area-inset-bottom', '${bottomDp}px');
                  s.setProperty('--safe-area-inset-left', '${leftDp}px');
                  s.setProperty('--safe-area-inset-right', '${rightDp}px');
                })();
            """.trimIndent()
            lastInsetsCss = css
            if (!destroyed && !webViewDestroyed) webView.evaluateJavascript(css, null)
            windowInsets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(view: WebView) {
        with(view.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val uri = request.url ?: return null
                // Enforce main-document origin isolation even for POST navigations where
                // shouldOverrideUrlLoading is not invoked by Android WebView.
                if (request.isForMainFrame && !isAllowedOrigin(uri)) {
                    return errorResponse(403, "Forbidden")
                }
                if (isAllowedOrigin(uri)) {
                    // Never return null on the bridge origin (returning null falls back to network).
                    return assetLoader.shouldInterceptRequest(uri)
                        ?: errorResponse(404, "Not Found")
                }
                return null
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val uri = request.url ?: return true
                if (isAllowedOrigin(uri)) {
                    return false
                }
                val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: ""
                if (
                    request.isForMainFrame &&
                    request.hasGesture() &&
                    (scheme == "https" || scheme == "http" || scheme == "mailto")
                ) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (e: ActivityNotFoundException) {
                        Log.w(TAG, "No activity to open external URI: $uri")
                    }
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                docGeneration++
                bridge.clearReplyProxy()
                cancelPendingFileChooser()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!destroyed && lastInsetsCss.isNotEmpty()) {
                    view.evaluateJavascript(lastInsetsCss, null)
                }
            }

            override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail,
            ): Boolean {
                Log.e(TAG, "WebView render process gone (didCrash=${detail.didCrash()})")
                docGeneration++
                cancelPendingFileChooser()
                bridge.clearReplyProxy()
                destroyWebViewSafely()
                if (!destroyed && !isFinishing) {
                    recreate()
                }
                return true
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!isAllowedOrigin(request.origin)) {
                    request.deny()
                    return
                }
                val needed = ArrayList<String>()
                for (res in request.resources) {
                    when (res) {
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> needed.add(Manifest.permission.RECORD_AUDIO)
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> needed.add(Manifest.permission.CAMERA)
                    }
                }
                if (needed.isEmpty()) {
                    request.deny()
                    return
                }
                val reqGen = docGeneration
                enqueuePermissions(needed.toTypedArray(), tag = request) { grants ->
                    if (destroyed || reqGen != docGeneration) {
                        try {
                            request.deny()
                        } catch (_: Exception) {}
                        return@enqueuePermissions
                    }
                    val allowed = request.resources.filter { res ->
                        when (res) {
                            PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                                grants[Manifest.permission.RECORD_AUDIO] == true
                            PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                                grants[Manifest.permission.CAMERA] == true
                            else -> false
                        }
                    }
                    try {
                        if (allowed.isNotEmpty()) {
                            request.grant(allowed.toTypedArray())
                        } else {
                            request.deny()
                        }
                    } catch (_: Exception) {}
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                cancelQueuedPermissionsByTag(request)
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                // Serialize choosers: if one is already active, reject the overlapping request
                // cleanly instead of clobbering the active launcher's callback/capture state.
                if (pendingFileCallback != null) {
                    filePathCallback.onReceiveValue(null)
                    return true
                }
                pendingFileCallback = filePathCallback
                fileChooserDocGen = docGeneration
                val launchGen = docGeneration

                val acceptTypes = fileChooserParams.acceptTypes?.toList() ?: emptyList()
                val captureImage = fileChooserParams.isCaptureEnabled &&
                    acceptTypes.any { it.startsWith("image/") }

                if (captureImage) {
                    if (hasPermission(Manifest.permission.CAMERA)) {
                        launchCameraOrFallback(fileChooserParams)
                    } else {
                        enqueuePermissions(arrayOf(Manifest.permission.CAMERA), tag = filePathCallback) { grants ->
                            if (destroyed || launchGen != docGeneration || pendingFileCallback !== filePathCallback) {
                                return@enqueuePermissions
                            }
                            if (grants[Manifest.permission.CAMERA] == true) {
                                launchCameraOrFallback(fileChooserParams)
                            } else {
                                cancelPendingFileChooser()
                            }
                        }
                    }
                } else {
                    launchFilePicker(fileChooserParams)
                }
                return true
            }

            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                val formatted = "${msg.sourceId()}:${msg.lineNumber()} ${msg.message()}"
                when (msg.messageLevel()) {
                    ConsoleMessage.MessageLevel.ERROR -> Log.e(CONSOLE_TAG, formatted)
                    ConsoleMessage.MessageLevel.WARNING -> Log.w(CONSOLE_TAG, formatted)
                    else -> Log.d(CONSOLE_TAG, formatted)
                }
                return true
            }
        }
    }

    private fun extractPickerUris(resultCode: Int, data: Intent?): List<Uri>? {
        if (resultCode != Activity.RESULT_OK || data == null) return null
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            val out = ArrayList<Uri>(clip.itemCount)
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { out.add(it) }
            }
            return out
        }
        return data.data?.let { listOf(it) }
    }

    /**
     * Reject `file://` URIs and any URI pointing at this app's own authorities so a
     * malicious third-party picker cannot exfiltrate private app files into the WebView.
     */
    private fun isSafeExternalPickerUri(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        if (scheme != "content") return false
        val authority = uri.authority?.lowercase(Locale.ROOT) ?: return false
        val pkg = packageName.lowercase(Locale.ROOT)
        if (authority == pkg || authority.startsWith("$pkg.")) {
            Log.w(TAG, "Rejected self-targeted picker URI: $uri")
            return false
        }
        return true
    }

    private fun launchCameraOrFallback(params: WebChromeClient.FileChooserParams) {
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        if (intent.resolveActivity(packageManager) != null) {
            var createdFile: File? = null
            try {
                val (file, uri) = createTempCaptureFile()
                createdFile = file
                pendingCaptureFile = file
                pendingCaptureUri = uri
                intent.putExtra(MediaStore.EXTRA_OUTPUT, uri)
                intent.addFlags(
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION,
                )
                fileChooserLauncher.launch(intent)
                return
            } catch (e: Exception) {
                Log.w(TAG, "Camera capture failed, falling back to picker: ${e.message}")
                createdFile?.delete()
                pendingCaptureFile = null
                pendingCaptureUri = null
            }
        }
        launchFilePicker(params)
    }

    private fun launchFilePicker(params: WebChromeClient.FileChooserParams) {
        val acceptTypes = params.acceptTypes?.filter { it.isNotBlank() } ?: emptyList()
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (acceptTypes.size == 1) acceptTypes[0] else "*/*"
            if (acceptTypes.size > 1) {
                putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
            }
            if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
        }
        try {
            fileChooserLauncher.launch(intent)
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "No file picker activity found: ${e.message}")
            cancelPendingFileChooser()
        }
    }

    private fun capturesDir(): File? {
        val pictures = getExternalFilesDir(Environment.DIRECTORY_PICTURES) ?: return null
        return File(pictures, CAPTURES_SUBDIR)
    }

    @Throws(IOException::class)
    private fun createTempCaptureFile(): Pair<File, Uri> {
        val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
        val dir = capturesDir() ?: throw IOException("Pictures external files dir unavailable")
        if (!dir.exists() && !dir.mkdirs()) {
            throw IOException("Failed to create captures directory")
        }
        val file = File.createTempFile("JPEG_${stamp}_", ".jpg", dir)
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
        return file to uri
    }

    private fun sweepStaleCaptures() {
        val dir = capturesDir() ?: return
        if (!dir.isDirectory) return
        val cutoff = System.currentTimeMillis() - CAPTURE_TTL_MS
        dir.listFiles()?.forEach { f ->
            if (f.isFile && f.lastModified() < cutoff) {
                f.delete()
            }
        }
    }

    private fun cancelPendingFileChooser() {
        val cb = pendingFileCallback
        val file = pendingCaptureFile
        pendingFileCallback = null
        pendingCaptureUri = null
        pendingCaptureFile = null
        fileChooserDocGen = -1
        file?.delete()
        cb?.onReceiveValue(null)
    }

    private fun destroyWebViewSafely() {
        if (!::webView.isInitialized || webViewDestroyed) return
        webViewDestroyed = true
        try {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.webChromeClient = null
            webView.destroy()
        } catch (_: Exception) {}
    }

    private fun errorResponse(code: Int, reason: String): WebResourceResponse =
        WebResourceResponse(
            "text/plain",
            "utf-8",
            code,
            reason,
            mapOf("Cache-Control" to "no-store"),
            ByteArrayInputStream(reason.toByteArray(Charsets.UTF_8)),
        )

    private class WebAssetsPathHandler(
        private val context: Context,
        private val rootDir: String,
    ) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse {
            val clean = path.trimStart('/').ifEmpty { "index.html" }
            if (clean.split('/').any { it == ".." || it == "." }) {
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Forbidden",
                    mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream("Forbidden".toByteArray(Charsets.UTF_8)),
                )
            }
            val assetPath = if (rootDir.isEmpty()) clean else "$rootDir/$clean"
            return try {
                val stream = context.assets.open(assetPath)
                WebResourceResponse(guessMimeType(clean), null, stream)
            } catch (_: IOException) {
                WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    404,
                    "Not Found",
                    mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream("Not Found".toByteArray(Charsets.UTF_8)),
                )
            }
        }

        private fun guessMimeType(path: String): String {
            val ext = path.substringAfterLast('.', "").lowercase(Locale.ROOT)
            return when (ext) {
                "html", "htm" -> "text/html"
                "js", "mjs" -> "application/javascript"
                "css" -> "text/css"
                "json" -> "application/json"
                "svg" -> "image/svg+xml"
                "png" -> "image/png"
                "jpg", "jpeg" -> "image/jpeg"
                "webp" -> "image/webp"
                "gif" -> "image/gif"
                "woff2" -> "font/woff2"
                "wasm" -> "application/wasm"
                else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                    ?: "application/octet-stream"
            }
        }
    }

    companion object {
        private const val TAG = "SivkitWebActivity"
        private const val CONSOLE_TAG = "SivkitWeb/Console"
        private const val CAPTURES_SUBDIR = "sivkit-captures"
        private const val CAPTURE_TTL_MS = 60L * 60L * 1000L
    }
}
