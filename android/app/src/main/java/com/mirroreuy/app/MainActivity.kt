package com.mirroreuy.app

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.android.material.chip.ChipGroup
import java.net.Inet4Address
import java.net.NetworkInterface

class MainActivity : AppCompatActivity() {

    private enum class RequestStage { IDLE, PERMISSIONS, SCREEN_CONSENT, STARTING_SERVICE, STOPPING_SERVICE }

    private data class CaptureRequest(val width: Int, val fps: Int, val preset: String)

    private lateinit var tvIpAddress: TextView
    private lateinit var tvConnInfoLabel: TextView
    private lateinit var tvStatus: TextView
    private lateinit var tvServerStatus: TextView
    private lateinit var tvVideoStatus: TextView
    private lateinit var tvAudioStatus: TextView
    private lateinit var tvClientStatus: TextView
    private lateinit var tvErrorStatus: TextView
    private lateinit var tvMetrics: TextView
    private lateinit var tvBadgeStatus: TextView
    private lateinit var btnToggleMirror: Button

    private lateinit var chipGroupConn: ChipGroup
    private lateinit var chipGroupMode: ChipGroup
    private lateinit var chipGroupRes: ChipGroup
    private lateinit var chipGroupFps: ChipGroup

    private var requestStage = RequestStage.IDLE
    private var pendingRequest: CaptureRequest? = null
    private var commandStartedAt = 0L
    private var commandSnapshot: CaptureStatusSnapshot? = null
    private var localError: String? = null
    private var infoMessage: String? = null

    private val uiHandler = Handler(Looper.getMainLooper())
    private val statusPoller = object : Runnable {
        override fun run() {
            refreshStatus()
            uiHandler.postDelayed(this, 1000)
        }
    }

    // Complete optional runtime permissions before showing screen-capture consent.
    // A denied audio or notification permission must never block video capture.
    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        if (requestStage == RequestStage.PERMISSIONS) launchScreenConsent()
    }

    private val captureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (requestStage != RequestStage.SCREEN_CONSENT) return@registerForActivityResult
        val request = pendingRequest
        val consent = result.data
        if (result.resultCode != Activity.RESULT_OK || consent == null || request == null) {
            finishRequest()
            infoMessage = getString(R.string.capture_consent_cancelled)
            refreshStatus()
            return@registerForActivityResult
        }
        if (isSessionActive(ScreenCaptureService.statusSnapshot)) {
            finishRequest()
            refreshStatus()
            return@registerForActivityResult
        }

        commandSnapshot = ScreenCaptureService.statusSnapshot
        commandStartedAt = SystemClock.elapsedRealtime()
        requestStage = RequestStage.STARTING_SERVICE
        pendingRequest = null
        val serviceIntent = Intent(this, ScreenCaptureService::class.java).apply {
            action = ScreenCaptureService.ACTION_START
            putExtra(ScreenCaptureService.EXTRA_RESULT_CODE, result.resultCode)
            putExtra(ScreenCaptureService.EXTRA_DATA, consent)
            putExtra(ScreenCaptureService.EXTRA_WIDTH, request.width)
            putExtra(ScreenCaptureService.EXTRA_FPS, request.fps)
            putExtra(ScreenCaptureService.EXTRA_PRESET, request.preset)
        }
        try {
            // The consent token is passed once and is never saved or reused.
            ContextCompat.startForegroundService(this, serviceIntent)
        } catch (error: Exception) {
            finishRequest()
            localError = getString(R.string.capture_start_failed, error.localizedMessage ?: error.javaClass.simpleName)
        }
        refreshStatus()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvIpAddress = findViewById(R.id.tvIpAddress)
        tvConnInfoLabel = findViewById(R.id.tvConnInfoLabel)
        tvStatus = findViewById(R.id.tvStatus)
        tvServerStatus = findViewById(R.id.tvServerStatus)
        tvVideoStatus = findViewById(R.id.tvVideoStatus)
        tvAudioStatus = findViewById(R.id.tvAudioStatus)
        tvClientStatus = findViewById(R.id.tvClientStatus)
        tvErrorStatus = findViewById(R.id.tvErrorStatus)
        tvMetrics = findViewById(R.id.tvMetrics)
        tvBadgeStatus = findViewById(R.id.tvBadgeStatus)
        btnToggleMirror = findViewById(R.id.btnToggleMirror)

        chipGroupConn = findViewById(R.id.chipGroupConn)
        chipGroupMode = findViewById(R.id.chipGroupMode)
        chipGroupRes = findViewById(R.id.chipGroupRes)
        chipGroupFps = findViewById(R.id.chipGroupFps)

        if (savedInstanceState != null) {
            requestStage = RequestStage.values().firstOrNull {
                it.name == savedInstanceState.getString(STATE_REQUEST_STAGE)
            } ?: RequestStage.IDLE
            if (savedInstanceState.containsKey(STATE_REQUEST_WIDTH)) {
                pendingRequest = CaptureRequest(
                    savedInstanceState.getInt(STATE_REQUEST_WIDTH, 720),
                    savedInstanceState.getInt(STATE_REQUEST_FPS, 30),
                    savedInstanceState.getString(STATE_REQUEST_PRESET) ?: PRESET_BALANCED
                )
            }
            commandStartedAt = savedInstanceState.getLong(STATE_COMMAND_STARTED_AT)
            localError = savedInstanceState.getString(STATE_LOCAL_ERROR)
            infoMessage = savedInstanceState.getString(STATE_INFO_MESSAGE)
        } else {
            restoreCaptureSettings()
            requestIgnoreBatteryOptimizations()
        }

        chipGroupConn.setOnCheckedStateChangeListener { _, _ -> updateConnectionBanner() }
        btnToggleMirror.setOnClickListener {
            if (requestStage != RequestStage.IDLE) return@setOnClickListener
            if (isSessionActive(ScreenCaptureService.statusSnapshot)) stopMirroring()
            else beginMirroring()
        }
        updateConnectionBanner()
        refreshStatus()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(STATE_REQUEST_STAGE, requestStage.name)
        pendingRequest?.let { request ->
            outState.putInt(STATE_REQUEST_WIDTH, request.width)
            outState.putInt(STATE_REQUEST_FPS, request.fps)
            outState.putString(STATE_REQUEST_PRESET, request.preset)
        }
        outState.putLong(STATE_COMMAND_STARTED_AT, commandStartedAt)
        outState.putString(STATE_LOCAL_ERROR, localError)
        outState.putString(STATE_INFO_MESSAGE, infoMessage)
        super.onSaveInstanceState(outState)
    }

    override fun onResume() {
        super.onResume()
        updateConnectionBanner()
        uiHandler.removeCallbacks(statusPoller)
        uiHandler.post(statusPoller)
    }

    override fun onPause() {
        uiHandler.removeCallbacks(statusPoller)
        super.onPause()
    }

    private fun beginMirroring() {
        localError = null
        infoMessage = null
        val request = CaptureRequest(
            width = when (chipGroupRes.checkedChipId) {
                R.id.chip480p -> 480
                R.id.chip1080p -> 1080
                else -> 720
            },
            fps = if (chipGroupFps.checkedChipId == R.id.chip60fps) 60 else 30,
            preset = if (chipGroupMode.checkedChipId == R.id.chipModeGame) PRESET_GAME else PRESET_BALANCED
        )
        pendingRequest = request
        getPreferences(Context.MODE_PRIVATE).edit()
            .putInt(STATE_REQUEST_WIDTH, request.width)
            .putInt(STATE_REQUEST_FPS, request.fps)
            .putString(STATE_REQUEST_PRESET, request.preset)
            .apply()
        val permissions = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !hasAudioPermission()) {
            permissions.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            permissions.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (permissions.isEmpty()) {
            launchScreenConsent()
        } else {
            requestStage = RequestStage.PERMISSIONS
            refreshStatus()
            try {
                permissionLauncher.launch(permissions.toTypedArray())
            } catch (error: Exception) {
                finishRequest()
                localError = getString(R.string.capture_permission_failed, error.localizedMessage ?: error.javaClass.simpleName)
                refreshStatus()
            }
        }
    }

    private fun launchScreenConsent() {
        if (pendingRequest == null || isSessionActive(ScreenCaptureService.statusSnapshot)) {
            finishRequest()
            refreshStatus()
            return
        }
        requestStage = RequestStage.SCREEN_CONSENT
        refreshStatus()
        try {
            val manager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            captureLauncher.launch(manager.createScreenCaptureIntent())
        } catch (error: Exception) {
            finishRequest()
            localError = getString(R.string.capture_consent_failed, error.localizedMessage ?: error.javaClass.simpleName)
            refreshStatus()
        }
    }

    private fun stopMirroring() {
        localError = null
        infoMessage = null
        commandSnapshot = ScreenCaptureService.statusSnapshot
        commandStartedAt = SystemClock.elapsedRealtime()
        requestStage = RequestStage.STOPPING_SERVICE
        try {
            startService(Intent(this, ScreenCaptureService::class.java).apply {
                action = ScreenCaptureService.ACTION_STOP
            })
        } catch (error: Exception) {
            finishRequest()
            localError = getString(R.string.capture_stop_failed, error.localizedMessage ?: error.javaClass.simpleName)
        }
        refreshStatus()
    }

    private fun finishRequest() {
        requestStage = RequestStage.IDLE
        pendingRequest = null
        commandSnapshot = null
        commandStartedAt = 0L
    }

    private fun reconcileServiceCommand(status: CaptureStatusSnapshot) {
        val waitingForStart = requestStage == RequestStage.STARTING_SERVICE
        val waitingForStop = requestStage == RequestStage.STOPPING_SERVICE
        if (!waitingForStart && !waitingForStop) return
        val changed = status !== commandSnapshot
        if ((waitingForStart && isSessionActive(status)) ||
            (waitingForStart && changed && status.phase == StreamPhase.ERROR) ||
            (waitingForStop && !isSessionActive(status))
        ) {
            finishRequest()
            return
        }
        val elapsed = SystemClock.elapsedRealtime() - commandStartedAt
        if (elapsed < 0 || elapsed >= SERVICE_COMMAND_TIMEOUT_MS) {
            finishRequest()
            localError = status.error ?: getString(
                if (waitingForStart) R.string.capture_start_timeout else R.string.capture_stop_timeout
            )
        }
    }

    private fun isSessionActive(status: CaptureStatusSnapshot): Boolean =
        status.phase == StreamPhase.STARTING ||
            status.phase == StreamPhase.READY ||
            status.phase == StreamPhase.STREAMING

    private fun restoreCaptureSettings() {
        // Reopening the Activity while the service runs must retain the options
        // selected for that session instead of showing fresh default chips.
        val settings = getPreferences(Context.MODE_PRIVATE)
        chipGroupRes.check(when (settings.getInt(STATE_REQUEST_WIDTH, 720)) {
            480 -> R.id.chip480p
            1080 -> R.id.chip1080p
            else -> R.id.chip720p
        })
        chipGroupFps.check(if (settings.getInt(STATE_REQUEST_FPS, 30) == 60) R.id.chip60fps else R.id.chip30fps)
        chipGroupMode.check(if (settings.getString(STATE_REQUEST_PRESET, PRESET_BALANCED) == PRESET_GAME)
            R.id.chipModeGame else R.id.chipModeScreen)
    }

    private fun hasAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun updateConnectionBanner() {
        if (chipGroupConn.checkedChipId == R.id.chipUsb) {
            tvConnInfoLabel.setTextIfChanged(getString(R.string.usb_connection_label, ScreenCaptureService.WS_PORT))
            tvIpAddress.typeface = Typeface.DEFAULT
            tvIpAddress.textSize = 14f
            tvIpAddress.setTextIfChanged(getString(R.string.usb_connection_instructions))
        } else {
            val ip = getWifiIpAddress()
            tvConnInfoLabel.setTextIfChanged(getString(
                if (ip == null) R.string.wifi_connection_unavailable else R.string.wifi_connection_label
            ))
            tvIpAddress.typeface = if (ip == null) Typeface.DEFAULT else Typeface.MONOSPACE
            tvIpAddress.textSize = if (ip == null) 14f else 18f
            tvIpAddress.setTextIfChanged(if (ip == null) getString(R.string.wifi_connection_instructions)
            else getString(R.string.wifi_connection_address, ip, ScreenCaptureService.WS_PORT))
        }
    }

    private fun refreshStatus() {
        // Read one immutable snapshot so labels cannot mix different sessions.
        val status = ScreenCaptureService.statusSnapshot
        reconcileServiceCommand(status)
        val active = isSessionActive(status)
        val pending = requestStage != RequestStage.IDLE
        val visibleError = localError ?: status.error.takeIf { !pending && infoMessage == null }

        val summary = when (requestStage) {
            RequestStage.PERMISSIONS -> getString(R.string.capture_waiting_permissions)
            RequestStage.SCREEN_CONSENT -> getString(R.string.capture_waiting_consent)
            RequestStage.STARTING_SERVICE -> getString(R.string.capture_starting)
            RequestStage.STOPPING_SERVICE -> getString(R.string.capture_stopping)
            RequestStage.IDLE -> infoMessage ?: when (status.phase) {
                StreamPhase.STOPPED -> getString(R.string.capture_ready_to_start)
                StreamPhase.STARTING -> getString(R.string.capture_starting)
                StreamPhase.READY -> getString(R.string.capture_waiting_pc)
                StreamPhase.STREAMING -> getString(R.string.capture_streaming)
                StreamPhase.ERROR -> getString(R.string.capture_failed)
            }
        }
        tvStatus.setTextIfChanged(summary)
        when {
            requestStage == RequestStage.STOPPING_SERVICE -> setBadge(getString(R.string.badge_stopping), 0xFF713F12.toInt(), 0xFFFDE68A.toInt())
            pending || status.phase == StreamPhase.STARTING -> setBadge(getString(R.string.badge_preparing), 0xFF713F12.toInt(), 0xFFFDE68A.toInt())
            visibleError != null -> setBadge(getString(R.string.badge_error), 0xFF7F1D1D.toInt(), 0xFFFECACA.toInt())
            status.phase == StreamPhase.STREAMING -> setBadge(getString(R.string.badge_live), 0xFF115E59.toInt(), 0xFF2DD4BF.toInt())
            status.phase == StreamPhase.READY -> setBadge(getString(R.string.badge_ready), 0xFF1E4A5F.toInt(), 0xFF67E8F9.toInt())
            else -> setBadge(getString(R.string.badge_offline), 0xFF1E4A5F.toInt(), 0xFF94B8C4.toInt())
        }

        tvServerStatus.setTextIfChanged(when (status.serverStatus) {
            ServerStatus.STOPPED -> getString(R.string.status_server_stopped)
            ServerStatus.STARTING -> getString(R.string.status_server_starting)
            ServerStatus.READY -> getString(R.string.status_server_ready, ScreenCaptureService.WS_PORT)
            ServerStatus.ERROR -> getString(R.string.status_server_error)
        })
        tvVideoStatus.setTextIfChanged(when (status.videoStatus) {
            VideoStatus.STOPPED -> getString(R.string.status_video_stopped)
            VideoStatus.STARTING -> getString(R.string.status_video_starting)
            VideoStatus.ACTIVE -> getString(R.string.status_video_active, status.fps)
            VideoStatus.ERROR -> getString(R.string.status_video_error)
        })
        val audioText = when (status.audioStatus) {
            AudioStatus.ACTIVE -> getString(R.string.status_audio_active)
            AudioStatus.STARTING -> getString(R.string.status_audio_starting)
            AudioStatus.PERMISSION_DENIED -> getString(R.string.status_audio_denied)
            AudioStatus.UNSUPPORTED -> getString(R.string.status_audio_unsupported)
            AudioStatus.ERROR -> getString(R.string.status_audio_error)
            AudioStatus.STOPPED -> when {
                Build.VERSION.SDK_INT < Build.VERSION_CODES.Q -> getString(R.string.status_audio_unsupported)
                !hasAudioPermission() -> getString(R.string.status_audio_optional)
                else -> getString(R.string.status_audio_stopped)
            }
        }
        val audioMessage = status.audioMessage?.takeIf { it.isNotBlank() }
        tvAudioStatus.setTextIfChanged(if (audioMessage == null) audioText else getString(R.string.status_with_detail, audioText, audioMessage))
        tvAudioStatus.setTextColor(if (status.audioStatus == AudioStatus.PERMISSION_DENIED ||
            status.audioStatus == AudioStatus.UNSUPPORTED || status.audioStatus == AudioStatus.ERROR
        ) 0xFFFDE68A.toInt() else 0xFF94B8C4.toInt())
        tvClientStatus.setTextIfChanged(getString(R.string.status_pc_clients, status.clients))
        tvErrorStatus.visibility = if (visibleError == null) View.GONE else View.VISIBLE
        if (visibleError != null) tvErrorStatus.setTextIfChanged(getString(R.string.status_error_detail, visibleError))

        tvMetrics.setTextIfChanged(if (active) {
            val preset = getString(if (status.preset == PRESET_GAME) R.string.preset_game else R.string.preset_balanced)
            getString(R.string.status_stream_metrics, preset, status.fps, status.targetFps,
                status.bitrateBps / 1_000_000.0, status.droppedVideoFrames, status.droppedAudioPackets)
        } else getString(R.string.status_settings_idle))

        btnToggleMirror.isEnabled = !pending
        btnToggleMirror.alpha = if (pending) 0.65f else 1f
        btnToggleMirror.setTextIfChanged(getString(when (requestStage) {
            RequestStage.PERMISSIONS, RequestStage.SCREEN_CONSENT -> R.string.capture_confirm_permissions
            RequestStage.STARTING_SERVICE -> R.string.capture_starting_button
            RequestStage.STOPPING_SERVICE -> R.string.capture_stopping_button
            RequestStage.IDLE -> if (active) R.string.capture_stop_button else R.string.capture_start_button
        }))
        btnToggleMirror.backgroundTintList = ColorStateList.valueOf(if (active) 0xFFEF4444.toInt() else 0xFF14B8A6.toInt())
        btnToggleMirror.setTextColor(if (active) 0xFFFFFFFF.toInt() else 0xFF0D2F3F.toInt())
        for (group in listOf(chipGroupMode, chipGroupRes, chipGroupFps)) {
            group.alpha = if (active || pending) 0.55f else 1f
            for (index in 0 until group.childCount) group.getChildAt(index).isEnabled = !active && !pending
        }
    }

    private fun setBadge(label: String, background: Int, foreground: Int) {
        tvBadgeStatus.setTextIfChanged(label)
        tvBadgeStatus.setBackgroundColor(background)
        tvBadgeStatus.setTextColor(foreground)
    }

    private fun TextView.setTextIfChanged(value: String) {
        if (text.toString() != value) text = value
    }

    private fun requestIgnoreBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (!pm.isIgnoringBatteryOptimizations(packageName)) {
            AlertDialog.Builder(this)
                .setTitle("Izinkan Berjalan Terus")
                .setMessage(
                    "Mirror Euy butuh berjalan terus di latar belakang agar mirroring tidak terputus. " +
                        "Tekan Izinkan pada layar berikutnya."
                )
                .setPositiveButton("Lanjut") { _, _ ->
                    try {
                        startActivity(Intent(
                            android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            Uri.parse("package:$packageName")
                        ))
                    } catch (_: Exception) {}
                }
                .setNegativeButton("Nanti") { dialog, _ -> dialog.dismiss() }
                .show()
        }
    }

    private fun getWifiIpAddress(): String? {
        try {
            val manager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            @Suppress("DEPRECATION")
            val ip = manager?.connectionInfo?.ipAddress ?: 0
            if (ip != 0) return String.format(
                "%d.%d.%d.%d", ip and 0xff, ip shr 8 and 0xff, ip shr 16 and 0xff, ip shr 24 and 0xff
            )
        } catch (_: Exception) {}

        try {
            val interfaces = NetworkInterface.getNetworkInterfaces().toList()
            val preferred = interfaces.filter {
                val name = it.name.lowercase()
                name.startsWith("wlan") || name.startsWith("ap") || name.startsWith("eth")
            }
            for (network in preferred + interfaces) {
                val name = network.name.lowercase()
                if (name.contains("rmnet") || name.contains("ccmni") || name.contains("tun")) continue
                for (address in network.inetAddresses) {
                    if (!address.isLoopbackAddress && address is Inet4Address) return address.hostAddress ?: continue
                }
            }
        } catch (_: Exception) {}
        return null
    }

    companion object {
        private const val PRESET_GAME = "game"
        private const val PRESET_BALANCED = "balanced"
        private const val SERVICE_COMMAND_TIMEOUT_MS = 10_000L
        private const val STATE_REQUEST_STAGE = "capture_request_stage"
        private const val STATE_REQUEST_WIDTH = "capture_request_width"
        private const val STATE_REQUEST_FPS = "capture_request_fps"
        private const val STATE_REQUEST_PRESET = "capture_request_preset"
        private const val STATE_COMMAND_STARTED_AT = "capture_command_started_at"
        private const val STATE_LOCAL_ERROR = "capture_local_error"
        private const val STATE_INFO_MESSAGE = "capture_info_message"
    }
}
