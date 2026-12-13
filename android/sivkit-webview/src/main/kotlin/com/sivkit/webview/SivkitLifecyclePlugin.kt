package com.sivkit.webview

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Built-in lifecycle and network-transition plugin for [SivkitWebActivity].
 *
 * Emits:
 * - `appResumed` when the host Activity returns to the foreground after `onStop`.
 * - `networkChanged` (debounced) when the default network handle or interface/IP
 *   addresses change, or when connectivity returns after launching offline.
 */
class SivkitLifecyclePlugin : SivkitPlugin {
    override val name: String = "SivkitLifecycle"

    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile
    private var host: SivkitHost? = null
    @Volatile
    private var destroyed = false
    private var wasStopped = false

    private var connectivity: ConnectivityManager? = null
    private var networkInitialized = false
    private var activeNetworkHandle: Long? = null
    private var activeLinkKey: String? = null

    private val emitNetworkChangedRunnable = Runnable {
        if (!destroyed) host?.emit(name, "networkChanged", emptyMap())
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            mainHandler.post {
                if (destroyed) return@post
                if (networkInitialized && activeNetworkHandle != network.networkHandle) {
                    activeNetworkHandle = network.networkHandle
                    activeLinkKey = null
                    scheduleNetworkChanged()
                }
            }
        }

        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            // Track interface + IPv4 addresses only so routine IPv6 privacy-extension
            // address rotation on the same active network does not tear down healthy links.
            val ipv4Addrs = linkProperties.linkAddresses
                .mapNotNull { it.address }
                .filterIsInstance<java.net.Inet4Address>()
                .mapNotNull { it.hostAddress }
                .sorted()
                .joinToString(",")
            val key = "${network.networkHandle}:${linkProperties.interfaceName.orEmpty()}:$ipv4Addrs"
            mainHandler.post {
                if (destroyed) return@post
                if (!networkInitialized) {
                    networkInitialized = true
                    activeNetworkHandle = network.networkHandle
                    activeLinkKey = key
                    return@post
                }
                if (key != activeLinkKey) {
                    activeNetworkHandle = network.networkHandle
                    activeLinkKey = key
                    scheduleNetworkChanged()
                }
            }
        }

        override fun onLost(network: Network) {
            mainHandler.post {
                if (destroyed) return@post
                if (activeNetworkHandle == network.networkHandle) {
                    activeNetworkHandle = null
                    activeLinkKey = null
                }
            }
        }
    }

    override fun onAttach(host: SivkitHost) {
        this.host = host
        val cm = host.context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm != null) {
            try {
                // If launched offline, mark initialized immediately so the first network coming up emits networkChanged.
                networkInitialized = cm.activeNetwork == null
                cm.registerDefaultNetworkCallback(networkCallback)
                connectivity = cm
            } catch (e: Exception) {
                Log.w(TAG, "Network callback unavailable (missing ACCESS_NETWORK_STATE?): ${e.message}")
            }
        }
    }

    override fun handle(call: SivkitCall) {
        call.reject("Unknown SivkitLifecycle method: ${call.method}")
    }

    override fun onStart() {
        if (wasStopped) {
            wasStopped = false
            if (!destroyed) host?.emit(name, "appResumed", emptyMap())
        }
    }

    override fun onStop() {
        wasStopped = true
    }

    override fun onDestroy() {
        destroyed = true
        mainHandler.removeCallbacks(emitNetworkChangedRunnable)
        connectivity?.let { cm ->
            try {
                cm.unregisterNetworkCallback(networkCallback)
            } catch (_: Exception) {}
        }
        connectivity = null
        host = null
    }

    private fun scheduleNetworkChanged() {
        mainHandler.removeCallbacks(emitNetworkChangedRunnable)
        mainHandler.postDelayed(emitNetworkChangedRunnable, NETWORK_CHANGE_DEBOUNCE_MS)
    }

    companion object {
        private const val TAG = "SivkitLifecyclePlugin"
        private const val NETWORK_CHANGE_DEBOUNCE_MS = 400L
    }
}
