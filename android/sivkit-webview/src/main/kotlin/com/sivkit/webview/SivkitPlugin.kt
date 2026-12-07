package com.sivkit.webview

import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Represents a single JS -> Kotlin RPC invocation on a [SivkitPlugin].
 * Guaranteed to settle at most once (resolve or reject).
 * If serializing a resolve payload fails, automatically settles with an error reply
 * instead of leaving the caller's Promise pending.
 */
class SivkitCall(
    val id: String,
    val plugin: String,
    val method: String,
    val args: Map<String, Any?>,
    private val onResolve: (Any?) -> Unit,
    private val onReject: (String) -> Unit,
) {
    private val settled = AtomicBoolean(false)

    fun getString(key: String, default: String = ""): String =
        (args[key] as? String) ?: default

    fun getBoolean(key: String, default: Boolean = false): Boolean =
        (args[key] as? Boolean) ?: default

    fun getInt(key: String, default: Int = 0): Int =
        (args[key] as? Number)?.toInt() ?: default

    fun resolve(data: Any? = null) {
        if (!settled.compareAndSet(false, true)) return
        try {
            onResolve(data)
        } catch (e: Exception) {
            onReject(e.message ?: "Failed to encode native response")
        }
    }

    fun reject(message: String) {
        if (settled.compareAndSet(false, true)) {
            onReject(message)
        }
    }
}

/**
 * Host capabilities exposed to every [SivkitPlugin] attached to a [SivkitWebActivity].
 */
interface SivkitHost {
    val activity: ComponentActivity
    val context: Context
    val isBridgeReady: Boolean
    fun emit(plugin: String, event: String, data: Map<String, Any?> = emptyMap())
    fun hasPermission(permission: String): Boolean
    fun requestPermissions(permissions: Array<String>, callback: (Map<String, Boolean>) -> Unit)
    fun runOnUiThread(block: () -> Unit)
    fun setRendererKeepAlive(keepAlive: Boolean) {}
}

/**
 * Lightweight native capability plugin registered onto a [SivkitWebActivity].
 */
interface SivkitPlugin {
    val name: String
    fun onAttach(host: SivkitHost) {}
    fun handle(call: SivkitCall)
    fun onStart() {}
    fun onStop() {}
    fun onNewIntent(intent: Intent) {}
    fun onDestroy() {}
}
