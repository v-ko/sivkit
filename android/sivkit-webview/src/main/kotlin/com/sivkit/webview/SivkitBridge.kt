package com.sivkit.webview

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.sivkit.core.JsonCodec

/**
 * Typed JSON-RPC + event bridge between WebView JS and Kotlin [SivkitPlugin]s
 * built on AndroidX `WebViewCompat.addWebMessageListener` (origin-restricted,
 * main-frame only, injected before any page script runs).
 */
class SivkitBridge(
    private val allowedOrigin: String,
    private val host: SivkitHost,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val plugins = LinkedHashMap<String, SivkitPlugin>()
    private var replyProxy: JavaScriptReplyProxy? = null
    private val bufferedEvents = ArrayDeque<String>()

    fun register(plugin: SivkitPlugin) {
        plugins[plugin.name] = plugin
        plugin.onAttach(host)
    }

    fun registeredPlugins(): Collection<SivkitPlugin> = plugins.values

    fun attachTo(webView: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Log.e(TAG, "WEB_MESSAGE_LISTENER is not supported by this WebView")
            return
        }
        WebViewCompat.addWebMessageListener(
            webView,
            JS_OBJECT_NAME,
            setOf(allowedOrigin),
        ) { _, message, sourceOrigin, isMainFrame, proxy ->
            if (!isMainFrame || sourceOrigin.toString() != allowedOrigin) {
                Log.w(TAG, "Rejected bridge message from origin=$sourceOrigin mainFrame=$isMainFrame")
                return@addWebMessageListener
            }
            val raw = message.data ?: return@addWebMessageListener
            handleIncomingMessage(raw, proxy)
        }
    }

    val isReady: Boolean
        get() = replyProxy != null

    fun clearReplyProxy() {
        runOnMain {
            replyProxy = null
            bufferedEvents.clear()
        }
    }

    private fun assignReplyProxy(proxy: JavaScriptReplyProxy) {
        replyProxy = proxy
        while (bufferedEvents.isNotEmpty() && replyProxy === proxy) {
            val frame = bufferedEvents.removeFirst()
            try {
                proxy.postMessage(frame)
            } catch (e: Exception) {
                Log.w(TAG, "Bridge postMessage failed while flushing buffer: ${e.message}")
                bufferedEvents.addFirst(frame)
                replyProxy = null
                return
            }
        }
    }

    fun emit(plugin: String, event: String, data: Map<String, Any?> = emptyMap()) {
        val frame = try {
            JsonCodec.canonicalJson(
                linkedMapOf(
                    "type" to "event",
                    "plugin" to plugin,
                    "event" to event,
                    "data" to data,
                ),
            )
        } catch (e: Exception) {
            Log.w(TAG, "Failed encoding event $plugin.$event: ${e.message}")
            return
        }
        runOnMain {
            val proxy = replyProxy
            if (proxy != null) {
                try {
                    proxy.postMessage(frame)
                } catch (e: Exception) {
                    Log.w(TAG, "Failed posting event $plugin.$event: ${e.message}")
                    replyProxy = null
                }
            } else {
                if (bufferedEvents.size >= MAX_BUFFERED_EVENTS) {
                    bufferedEvents.removeFirst()
                }
                bufferedEvents.addLast(frame)
            }
        }
    }

    private fun handleIncomingMessage(raw: String, proxy: JavaScriptReplyProxy) {
        val obj = try {
            JsonCodec.parseObject(raw)
        } catch (e: Exception) {
            Log.w(TAG, "Malformed bridge JSON: ${e.message}")
            return
        }

        when (obj["type"]?.toString()) {
            "hello" -> {
                val ready = JsonCodec.canonicalJson(
                    linkedMapOf(
                        "type" to "ready",
                        "plugins" to plugins.keys.toList(),
                    ),
                )
                safePost(proxy, ready)
                assignReplyProxy(proxy)
            }

            "call" -> {
                if (replyProxy == null) {
                    assignReplyProxy(proxy)
                }
                val id = obj["id"]?.toString() ?: return
                val pluginName = obj["plugin"]?.toString() ?: ""
                val method = obj["method"]?.toString() ?: ""
                @Suppress("UNCHECKED_CAST")
                val args = (obj["args"] as? Map<String, Any?>) ?: emptyMap()

                val plugin = plugins[pluginName]
                if (plugin == null) {
                    sendError(proxy, id, "Unknown plugin: $pluginName")
                    return
                }

                val call = SivkitCall(
                    id = id,
                    plugin = pluginName,
                    method = method,
                    args = args,
                    onResolve = { data ->
                        // Serialize synchronously before posting so encoding failures propagate
                        // back to SivkitCall.resolve() -> onReject() instead of hanging JS.
                        val encoded = JsonCodec.canonicalJson(
                            linkedMapOf(
                                "type" to "result",
                                "id" to id,
                                "data" to data,
                            ),
                        )
                        runOnMain { safePost(proxy, encoded) }
                    },
                    onReject = { msg -> sendError(proxy, id, msg) },
                )

                try {
                    plugin.handle(call)
                } catch (e: Exception) {
                    call.reject(e.message ?: e::class.java.simpleName)
                }
            }
        }
    }

    private fun sendError(proxy: JavaScriptReplyProxy, id: String, message: String) {
        val safeMsg = try {
            JsonCodec.requireValidUnicode(message)
            message
        } catch (_: Exception) {
            "Native bridge error"
        }
        val frame = JsonCodec.canonicalJson(
            linkedMapOf(
                "type" to "error",
                "id" to id,
                "message" to safeMsg,
            ),
        )
        runOnMain { safePost(proxy, frame) }
    }

    private fun safePost(proxy: JavaScriptReplyProxy, payload: String) {
        try {
            proxy.postMessage(payload)
        } catch (e: Exception) {
            Log.w(TAG, "Bridge postMessage failed: ${e.message}")
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    companion object {
        const val JS_OBJECT_NAME = "__sivkitNative"
        private const val TAG = "SivkitBridge"
        private const val MAX_BUFFERED_EVENTS = 64
    }
}

/**
 * Built-in navigation plugin routing Android system back/gesture into the WebView
 * whenever the web app reports `canGoBack = true`.
 */
class SivkitNavPlugin : SivkitPlugin {
    override val name: String = "SivkitNav"
    private var host: SivkitHost? = null
    private var backCallback: OnBackPressedCallback? = null

    override fun onAttach(host: SivkitHost) {
        this.host = host
        host.runOnUiThread {
            val cb = object : OnBackPressedCallback(false) {
                override fun handleOnBackPressed() {
                    host.emit(name, "backButton")
                }
            }
            backCallback = cb
            host.activity.onBackPressedDispatcher.addCallback(host.activity, cb)
        }
    }

    override fun handle(call: SivkitCall) {
        when (call.method) {
            "setCanGoBack" -> {
                val enabled = call.getBoolean("enabled", false)
                host?.runOnUiThread { backCallback?.isEnabled = enabled }
                call.resolve()
            }
            else -> call.reject("Unknown method: ${call.method}")
        }
    }

    override fun onDestroy() {
        host?.runOnUiThread {
            backCallback?.remove()
            backCallback = null
        }
        host = null
    }
}
