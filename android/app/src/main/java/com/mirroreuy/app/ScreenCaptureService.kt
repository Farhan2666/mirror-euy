package com.mirroreuy.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.SystemClock
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.java_websocket.WebSocket
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

class ScreenCaptureService : Service() {
    companion object {
        const val ACTION_START = "com.mirroreuy.app.ACTION_START"
        const val ACTION_STOP = "com.mirroreuy.app.ACTION_STOP"
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_DATA = "data"
        const val EXTRA_WIDTH = "stream_width"
        const val EXTRA_FPS = "target_fps"
        const val EXTRA_QUALITY = "jpeg_quality" // Accepted from older Activities.
        const val EXTRA_PRESET = "stream_preset"
        const val WS_PORT = 8888
        private const val CHANNEL_ID = "mirror_euy_capture"
        private const val NOTIF_ID = 101
        private const val MAX_CLIENTS = 4
        private const val MAX_CLIENT_MESSAGE_BYTES = 512
        private const val MAX_ENCODED_FRAME_BYTES = 2 * 1024 * 1024 - 16

        @Volatile var isRunning = false
            private set
        @Volatile var connectedClients = 0
            private set
        @Volatile var currentFps = 0
            private set
        @Volatile var lastError: String? = null
            private set
        @Volatile var statusSnapshot = CaptureStatusSnapshot()
            private set
        private val statusLock = Any()
        private var activeInstance: ScreenCaptureService? = null
    }

    // Service/projection/status work stays on this handler. As in the original
    // streaming path, a separate thread continuously drains encoder output.
    // A fair codec lock serializes drain, stop/resize and setParameters without
    // making video wait for status publication or handler polling intervals.
    private var captureThread: HandlerThread? = null
    @Volatile private var captureHandler: Handler? = null
    @Volatile private var destroying = false
    private var sessionGeneration = 0L
    @Volatile private var running = false
    private var measuredFps = 0
    private var clientCount = 0
    private var captureError: String? = null
    private var publishedSnapshot = CaptureStatusSnapshot()
    private var sessionStartId = 0
    private var mediaProjection: MediaProjection? = null
    private var projectionCallback: MediaProjection.Callback? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var displayManager: DisplayManager? = null
    private var wsServer: StreamWebSocketServer? = null
    private val clients = ConcurrentHashMap<WebSocket, WebSocketMediaClient>()
    @Volatile private var mediaCodec: MediaCodec? = null
    private var encoderSurface: Surface? = null
    private val codecLock = ReentrantLock(true)
    @Volatile private var encoderActive = false
    private var encoderThread: Thread? = null
    private var firstPicturePending = true
    private val parameterCache = H264ParameterCache(MAX_ENCODED_FRAME_BYTES)
    private var partialFrame: ByteArrayOutputStream? = null
    private var partialTimestampUs = 0L
    private var syncLimiter = KeyframeRequestLimiter()
    private var audioRecord: AudioRecord? = null
    private var audioThread: Thread? = null
    private val audioActive = AtomicBoolean(false)
    private var baseShortEdge = 720
    private var streamWidth = 720
    private var streamHeight = 1280
    private var targetFps = 60
    private var densityDpi = DisplayMetrics.DENSITY_HIGH
    private var capturedWidth: Int? = null
    private var capturedHeight: Int? = null
    private var resizeScheduled = false
    private var preset = StreamPreset.forSettings("balanced", 720, 60)
    private var bitrateController = AdaptiveBitrateController(preset)
    private var bitrateBps = preset.initialBitrateBps
    // Preserve the original fixed quality target while restoring performance.
    // Transport queues remain bounded independently of bitrate adaptation.
    private var adaptiveBitrateEnabled = false
    private var serverStatus = ServerStatus.STOPPED
    private var videoStatus = VideoStatus.STOPPED
    private var audioStatus = AudioStatus.STOPPED
    private var audioMessage: String? = null
    private var phase = StreamPhase.STOPPED
    private var startedAtMs = 0L
    private var encoderStartedAtMs = 0L
    @Volatile private var lastVideoFrameAtMs: Long? = null
    private var fpsTickAtMs = 0L
    private val fpsCounter = AtomicInteger()
    private var sequence = 0L
    private var retiredVideoDrops = 0L
    private var retiredAudioDrops = 0L

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {}
        override fun onDisplayChanged(displayId: Int) {
            if (displayId == Display.DEFAULT_DISPLAY) scheduleResize()
        }
    }

    override fun onCreate() {
        super.onCreate()
        synchronized(statusLock) { activeInstance = this }
        captureThread = HandlerThread("MirrorEuyCapture").apply { start() }
        captureHandler = Handler(captureThread!!.looper)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                if (running) {
                    captureHandler?.post { sessionStartId = startId }
                    return START_NOT_STICKY
                }
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                val data: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_DATA)
                }
                val width = intent.getIntExtra(EXTRA_WIDTH, 720).coerceIn(240, 1080)
                val fps = intent.getIntExtra(EXTRA_FPS, 60).coerceIn(15, 60)
                val selectedPreset = intent.getStringExtra(EXTRA_PRESET)
                    ?: if (intent.getIntExtra(EXTRA_QUALITY, 60) <= 45) "game" else "balanced"
                try {
                    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
                    ServiceCompat.startForeground(this, NOTIF_ID, createNotification(), type)
                    captureHandler?.post {
                        if (destroying || running) return@post
                        sessionStartId = startId
                        if (resultCode != Activity.RESULT_OK || data == null) {
                            failCapture("Izin rekam layar belum diberikan", videoFailure = true)
                            return@post
                        }
                        baseShortEdge = width
                        targetFps = fps
                        preset = StreamPreset.forSettings(selectedPreset, width, fps)
                        bitrateController = AdaptiveBitrateController(preset)
                        bitrateBps = preset.initialBitrateBps
                        startStreaming(resultCode, data)
                    }
                } catch (error: Exception) {
                    captureHandler?.post { sessionStartId = startId; failCapture("Gagal memulai layanan: ${error.message}", videoFailure = true) }
                }
            }
            ACTION_STOP -> captureHandler?.post { stopStreaming(); stopSelf(startId) }
        }
        return START_NOT_STICKY
    }

    @Suppress("DEPRECATION")
    private fun computeStreamDimensions() {
        val metrics = DisplayMetrics()
        (getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay.getRealMetrics(metrics)
        densityDpi = metrics.densityDpi
        val width = (capturedWidth ?: metrics.widthPixels).coerceAtLeast(1)
        val height = (capturedHeight ?: metrics.heightPixels).coerceAtLeast(1)
        val shortEdge = (baseShortEdge and 0xFFFE).coerceAtLeast(16)
        if (width > height) {
            streamHeight = shortEdge
            streamWidth = ((shortEdge.toLong() * width / height).toInt() and 0xFFFE).coerceIn(16, 8192)
        } else {
            streamWidth = shortEdge
            streamHeight = ((shortEdge.toLong() * height / width).toInt() and 0xFFFE).coerceIn(16, 8192)
        }
    }

    private fun createH264Encoder(): Pair<MediaCodec, Surface> {
        // Try the same system-preferred encoder as the smooth original build
        // before considering another codec. Do not silently change the profile.
        val fallbackNames = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
            .filter { info -> info.isEncoder && info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_VIDEO_AVC, true) } }
            .map { it.name }
        val attemptedNames = HashSet<String>()
        var lastFailure: Exception? = null
        for (name in listOf<String?>(null) + fallbackNames) {
            if (name != null && name in attemptedNames) continue
            var codec: MediaCodec? = null
            var surface: Surface? = null
            try {
                codec = if (name == null) MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
                    else MediaCodec.createByCodecName(name)
                attemptedNames.add(codec.name)
                val caps = codec.codecInfo.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC)
                require(caps.colorFormats.contains(MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)) {
                    "Encoder tidak menerima layar sebagai sumber"
                }
                val baselineLevel = caps.profileLevels
                    .filter { it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline }
                    .maxOfOrNull { it.level } ?: MediaCodecInfo.CodecProfileLevel.AVCLevel5
                fun format(includeLevel: Boolean) = MediaFormat.createVideoFormat(
                    MediaFormat.MIMETYPE_VIDEO_AVC, streamWidth, streamHeight
                ).apply {
                    setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                    setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                    // The original supplied the encoder's highest Baseline level.
                    // Retain it for the selected size/FPS instead of its default.
                    if (includeLevel) setInteger(MediaFormat.KEY_LEVEL, baselineLevel)
                    setInteger(MediaFormat.KEY_BIT_RATE, bitrateBps)
                    setInteger(MediaFormat.KEY_FRAME_RATE, targetFps)
                    setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, preset.iFrameIntervalSeconds)
                    setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000L)
                    if (caps.encoderCapabilities.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR)) {
                        setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR)
                    }
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                }
                try {
                    codec.configure(format(includeLevel = true), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                } catch (error: Exception) {
                    // Some codecs reject a level hint. Preserve Baseline when
                    // retrying rather than falling through to Main/High output.
                    Log.w("MirrorEuy", "Explicit Baseline level rejected by ${codec.name}: ${error.message}")
                    codec.reset()
                    codec.configure(format(includeLevel = false), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                }
                surface = codec.createInputSurface()
                codec.start()
                Log.i("MirrorEuy", "Encoder ${codec.name}: ${streamWidth}x${streamHeight}, target $targetFps FPS, $bitrateBps bps")
                return codec to surface
            } catch (error: Exception) {
                lastFailure = error
                try { codec?.release() } catch (_: Exception) {}
                try { surface?.release() } catch (_: Exception) {}
            }
        }
        throw IllegalStateException("Encoder H.264 Baseline tidak tersedia untuk pengaturan ini.", lastFailure)
    }

    private fun startEncoderDrain() {
        val codec = mediaCodec ?: return
        val generation = sessionGeneration
        encoderActive = true
        firstPicturePending = true
        encoderStartedAtMs = SystemClock.elapsedRealtime()
        encoderThread = Thread({
            val info = MediaCodec.BufferInfo()
            try {
                while (running && encoderActive && mediaCodec === codec) {
                    codecLock.withLock {
                        if (!running || !encoderActive || mediaCodec !== codec) return@withLock
                        // Wait for actual output, as the original drain did.
                        // Release the lock after every buffer so stop/resync can
                        // run between frames without a fixed 4 ms polling gap.
                        val index = codec.dequeueOutputBuffer(info, 10_000)
                        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            for (key in listOf("csd-0", "csd-1")) {
                                val csd = codec.outputFormat.getByteBuffer(key)?.duplicate() ?: continue
                                require(csd.remaining() <= 131072) { "Konfigurasi H.264 terlalu besar" }
                                val bytes = ByteArray(csd.remaining())
                                csd.get(bytes)
                                if (bytes.isNotEmpty()) parameterCache.inspect(bytes, allowRawParameter = true)
                            }
                        } else if (index >= 0) {
                            val bytes = try {
                                val buffer = codec.getOutputBuffer(index)
                                if (buffer == null || info.size <= 0) null else {
                                    require(info.size <= MAX_ENCODED_FRAME_BYTES) { "Frame terlalu besar; turunkan resolusi" }
                                    buffer.position(info.offset)
                                    buffer.limit(info.offset + info.size)
                                    ByteArray(info.size).also { buffer.get(it) }
                                }
                            } finally {
                                // Give the encoder its output slot back before
                                // packet parsing and per-viewer network work.
                                codec.releaseOutputBuffer(index, false)
                            }
                            if (bytes != null) consumeEncodedBuffer(bytes, info, codec, generation)
                            check(info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM == 0) {
                                "Encoder berhenti menghasilkan gambar"
                            }
                        }
                    }
                }
            } catch (error: Exception) {
                captureHandler?.post {
                    if (generation == sessionGeneration && running && encoderActive && mediaCodec === codec) {
                        failCapture("Video terhenti: ${error.message}", videoFailure = true)
                    }
                }
            }
        }, "MirrorEuyH264").apply { start() }
    }

    private fun consumeEncodedBuffer(
        bytes: ByteArray, info: MediaCodec.BufferInfo, codec: MediaCodec, generation: Long,
    ) {
        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) {
            parameterCache.inspect(bytes, allowRawParameter = true)
            return
        }
        val partial = info.flags and MediaCodec.BUFFER_FLAG_PARTIAL_FRAME != 0
        var complete = bytes
        if (partial || partialFrame != null) {
            if (partialFrame == null) {
                partialFrame = ByteArrayOutputStream()
                partialTimestampUs = info.presentationTimeUs
            }
            require(partialTimestampUs == info.presentationTimeUs) { "Frame H.264 terpotong saat encoder berganti waktu" }
            val pending = partialFrame!!
            require(pending.size().toLong() + bytes.size <= MAX_ENCODED_FRAME_BYTES) { "Frame H.264 terfragmentasi terlalu besar" }
            pending.write(bytes)
            if (partial) return
            complete = pending.toByteArray()
            partialFrame = null
        }
        val unit = parameterCache.inspect(complete)
        if (!unit.hasPicture) return
        val firstPicture = firstPicturePending
        firstPicturePending = false
        val now = SystemClock.elapsedRealtime()
        lastVideoFrameAtMs = now
        fpsCounter.incrementAndGet()
        val packet = parameterCache.videoPacket(unit)
        if (packet != null) {
            for (client in clients.values) {
                if (unit.keyframe && client.metrics().waitingForKeyframe) client.sendControl(infoJson(), now)
                if (client.sendVideo(packet, unit.keyframe, now) == MediaDecision.DROP) requestSyncFrame()
            }
        } else requestSyncFrame()
        if (firstPicture) captureHandler?.post {
            if (generation == sessionGeneration && running && encoderActive && mediaCodec === codec) {
                videoStatus = VideoStatus.ACTIVE
                publishStatus()
            }
        }
    }

    private fun stopEncoder() {
        // Publish stop before taking the lock. The drain cannot start another
        // dequeue after its current buffer, even when stop is waiting for it.
        encoderActive = false
        val thread = encoderThread
        codecLock.withLock {
            try { virtualDisplay?.setSurface(null) } catch (_: Exception) {}
            try { mediaCodec?.stop() } catch (_: Exception) {}
            try { mediaCodec?.release() } catch (_: Exception) {}
            try { encoderSurface?.release() } catch (_: Exception) {}
            mediaCodec = null
            encoderSurface = null
            parameterCache.clear()
            partialFrame = null
        }
        // No join while holding codecLock, and the drain never waits for the
        // capture handler. This also keeps rotation/restart free of deadlocks.
        try { thread?.join(300) } catch (_: InterruptedException) { Thread.currentThread().interrupt() }
        encoderThread = null
    }

    private fun requestSyncFrame() = codecLock.withLock {
        if (!encoderActive || !syncLimiter.tryAcquire(SystemClock.elapsedRealtime())) return@withLock
        try { mediaCodec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }) }
        catch (error: Exception) { Log.w("MirrorEuy", "Encoder keyframe request: ${error.message}") }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        captureHandler?.post { scheduleResize() }
    }

    private fun scheduleResize() {
        if (!running || virtualDisplay == null || resizeScheduled) return
        resizeScheduled = true
        captureHandler?.post {
            resizeScheduled = false
            if (!running || virtualDisplay == null) return@post
            val changed = codecLock.withLock {
                val oldWidth = streamWidth
                val oldHeight = streamHeight
                computeStreamDimensions()
                (oldWidth != streamWidth || oldHeight != streamHeight).also { changed ->
                    // Do not publish new geometry with an old encoder's frame.
                    if (changed) encoderActive = false
                }
            }
            if (!changed) return@post
            try {
                videoStatus = VideoStatus.STARTING
                clients.values.forEach { it.markNeedsKeyframe() }
                stopEncoder()
                val (codec, surface) = createH264Encoder()
                mediaCodec = codec
                encoderSurface = surface
                virtualDisplay?.resize(streamWidth, streamHeight, densityDpi)
                virtualDisplay?.setSurface(surface)
                syncLimiter = KeyframeRequestLimiter()
                startEncoderDrain()
                broadcastInfo()
                publishStatus()
            } catch (error: Exception) {
                failCapture("Gagal menyesuaikan rotasi layar: ${error.message}", videoFailure = true)
            }
        }
    }

    private fun startStreaming(resultCode: Int, data: Intent) {
        if (running || destroying) return
        running = true
        captureError = null
        sessionGeneration++
        val generation = sessionGeneration
        serverStatus = ServerStatus.STARTING
        videoStatus = VideoStatus.STARTING
        audioStatus = AudioStatus.STARTING
        audioMessage = null
        phase = StreamPhase.STARTING
        capturedWidth = null
        capturedHeight = null
        startedAtMs = SystemClock.elapsedRealtime()
        fpsTickAtMs = startedAtMs
        fpsCounter.set(0)
        measuredFps = 0
        lastVideoFrameAtMs = null
        retiredVideoDrops = 0
        retiredAudioDrops = 0
        sequence = 0
        adaptiveBitrateEnabled = false
        syncLimiter = KeyframeRequestLimiter()
        publishStatus()
        try {
            // A previous serialized stop may have removed the early foreground
            // promotion after a rapid Stop -> Start request. Reassert it here,
            // immediately before acquiring the new projection session.
            val foregroundType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
            ServiceCompat.startForeground(this, NOTIF_ID, createNotification(), foregroundType)
            computeStreamDimensions()
            wsServer = StreamWebSocketServer(InetSocketAddress("0.0.0.0", WS_PORT)).apply {
                isReuseAddr = true
                isTcpNoDelay = true
                connectionLostTimeout = 15
                start()
            }
            val manager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            mediaProjection = manager.getMediaProjection(resultCode, data)
                ?: throw IllegalStateException("Sesi rekam layar tidak tersedia; berikan izin lagi")
            projectionCallback = object : MediaProjection.Callback() {
                override fun onStop() {
                    if (generation == sessionGeneration && running) { stopStreaming(); stopSelf(sessionStartId) }
                }
                override fun onCapturedContentResize(width: Int, height: Int) {
                    if (generation != sessionGeneration || !running || width <= 0 || height <= 0) return
                    capturedWidth = width
                    capturedHeight = height
                    scheduleResize()
                }
            }
            mediaProjection!!.registerCallback(projectionCallback!!, captureHandler)
            val (codec, surface) = createH264Encoder()
            mediaCodec = codec
            encoderSurface = surface
            virtualDisplay = mediaProjection!!.createVirtualDisplay("MirrorEuyDisplay", streamWidth, streamHeight,
                densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, captureHandler)
                ?: throw IllegalStateException("Layar virtual tidak dapat dibuat")
            startEncoderDrain()
            displayManager = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
            displayManager?.registerDisplayListener(displayListener, captureHandler)
            startAudioCapture(generation)
            captureHandler?.post(heartbeat)
            getSystemService(NotificationManager::class.java).notify(NOTIF_ID, createNotification())
        } catch (error: Exception) {
            failCapture("Gagal memulai mirroring: ${error.message}", videoFailure = true)
        }
    }

    @SuppressLint("MissingPermission")
    private fun startAudioCapture(generation: Long) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            audioStatus = AudioStatus.UNSUPPORTED
            audioMessage = "Audio aplikasi memerlukan Android 10 atau lebih baru. Video tetap berjalan."
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            audioStatus = AudioStatus.PERMISSION_DENIED
            audioMessage = "Izin audio belum diberikan. Hentikan sesi dan izinkan audio untuk menyertakan suara."
            return
        }
        val projection = mediaProjection ?: return
        try {
            val configuration = AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA).addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN).build()
            val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(48000).setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build()
            val minimum = AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_STEREO,
                AudioFormat.ENCODING_PCM_16BIT).coerceAtLeast(4096)
            val recorder = AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(minimum * 2)
                .setAudioPlaybackCaptureConfig(configuration).build()
            audioRecord = recorder
            check(recorder.state == AudioRecord.STATE_INITIALIZED) { "Perekam audio gagal disiapkan" }
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Perekam audio belum berjalan" }
            audioActive.set(true)
            audioStatus = AudioStatus.ACTIVE
            audioMessage = "Audio siap. Aplikasi sumber dapat membatasi perekaman suaranya."
            audioThread = Thread({
                val buffer = ByteArray(4096)
                try {
                    while (audioActive.get()) {
                        val read = recorder.read(buffer, 0, buffer.size)
                        if (!audioActive.get()) break
                        check(read >= 0) { "Perekaman audio terhenti (kode $read)" }
                        if (read == 0) { Thread.sleep(5); continue }
                        if (clients.isEmpty()) continue
                        val packet = ByteArray(read + 1)
                        packet[0] = 0x02
                        buffer.copyInto(packet, 1, 0, read)
                        val now = SystemClock.elapsedRealtime()
                        clients.values.forEach { it.sendAudio(packet, now) }
                    }
                } catch (error: Exception) {
                    if (audioActive.get()) captureHandler?.post {
                        if (generation == sessionGeneration && running) audioFailed(error.message ?: "Perekaman audio terhenti")
                    }
                }
            }, "MirrorEuyAudio").apply { start() }
        } catch (error: Exception) { audioFailed(error.message ?: "Audio tidak dapat disiapkan") }
    }

    private fun audioFailed(message: String) {
        stopAudio()
        audioStatus = AudioStatus.ERROR
        audioMessage = "Audio terhenti: ${message.take(180)}. Video tetap berjalan."
        publishStatus()
    }

    private fun stopAudio() {
        audioActive.set(false)
        try { audioRecord?.stop() } catch (_: Exception) {}
        try { audioThread?.join(500) } catch (_: InterruptedException) { Thread.currentThread().interrupt() }
        try { audioRecord?.release() } catch (_: Exception) {}
        audioRecord = null
        audioThread = null
    }

    private val heartbeat = object : Runnable {
        override fun run() {
            if (!running) return
            val now = SystemClock.elapsedRealtime()
            val elapsed = (now - fpsTickAtMs).coerceAtLeast(1)
            val encodedFrames = fpsCounter.getAndSet(0)
            measuredFps = if (clients.isEmpty()) 0 else (encodedFrames * 1000L / elapsed).toInt()
            fpsTickAtMs = now
            var congested = false
            clients.values.forEach { if (it.checkCongestion(now)) congested = true }
            val proposedBitrate = if (adaptiveBitrateEnabled) bitrateController.update(now, congested, clients.isNotEmpty()) else null
            if (proposedBitrate != null && adaptiveBitrateEnabled && encoderActive) {
                try {
                    codecLock.withLock {
                        mediaCodec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, proposedBitrate) })
                        bitrateBps = proposedBitrate
                    }
                } catch (error: Exception) {
                    bitrateController.resetTo(bitrateBps)
                    adaptiveBitrateEnabled = false
                    Log.w("MirrorEuy", "Encoder does not support live bitrate changes: ${error.message}")
                }
            }
            if (clients.values.any { it.metrics().waitingForKeyframe }) requestSyncFrame()
            if (videoStatus == VideoStatus.STARTING && now - encoderStartedAtMs > 8000) {
                failCapture("Belum ada gambar dari perekam layar. Coba mulai kembali dengan 720p / 30 FPS.", videoFailure = true)
                return
            }
            publishStatus()
            captureHandler?.postDelayed(this, 1000)
        }
    }

    private fun infoJson(): String = JSONObject().put("type", "info").put("app", "mirror-euy")
        .put("protocolVersion", 2).put("platform", "android").put("codec", "h264")
        .put("width", streamWidth).put("height", streamHeight).put("device", Build.MODEL.take(120))
        .put("audioSampleRate", 48000).put("audioChannels", 2).put("preset", preset.name)
        .put("targetFps", targetFps).put("bitrateBps", bitrateBps).toString()

    private fun statusJson(nowMs: Long): String {
        val snapshot = publishedSnapshot
        return JSONObject().put("type", "status").put("app", "mirror-euy").put("protocolVersion", 2)
            .put("platform", "android").put("status", snapshot.phase.name.lowercase(Locale.ROOT))
            .put("serverStatus", snapshot.serverStatus.name.lowercase(Locale.ROOT))
            .put("videoStatus", snapshot.videoStatus.name.lowercase(Locale.ROOT))
            .put("audioStatus", snapshot.audioStatus.name.lowercase(Locale.ROOT))
            .put("audioMessage", snapshot.audioMessage ?: JSONObject.NULL).put("error", snapshot.error ?: JSONObject.NULL)
            .put("preset", snapshot.preset).put("fps", snapshot.fps).put("targetFps", snapshot.targetFps)
            .put("bitrateBps", snapshot.bitrateBps).put("minBitrateBps", snapshot.minBitrateBps)
            .put("maxBitrateBps", snapshot.maxBitrateBps).put("clients", snapshot.clients)
            .put("droppedVideoFrames", snapshot.droppedVideoFrames).put("droppedAudioPackets", snapshot.droppedAudioPackets)
            .put("lastVideoFrameAgeMs", snapshot.lastVideoFrameAgeMs ?: JSONObject.NULL)
            .put("adaptiveBitrateEnabled", adaptiveBitrateEnabled).put("sequence", sequence)
            .put("uptimeMs", if (startedAtMs > 0) (nowMs - startedAtMs).coerceAtLeast(0) else 0).toString()
    }

    private fun publishStatus() {
        val now = SystemClock.elapsedRealtime()
        val metrics = clients.values.map { it.metrics() }
        clientCount = clients.size
        if (phase != StreamPhase.ERROR) {
            phase = when {
                !running -> StreamPhase.STOPPED
                serverStatus != ServerStatus.READY || videoStatus != VideoStatus.ACTIVE -> StreamPhase.STARTING
                metrics.any { it.hasVideo && !it.waitingForKeyframe } -> StreamPhase.STREAMING
                else -> StreamPhase.READY
            }
        }
        publishedSnapshot = CaptureStatusSnapshot(phase, serverStatus, videoStatus, audioStatus, audioMessage,
            captureError, preset.name, measuredFps, targetFps, bitrateBps,
            if (adaptiveBitrateEnabled) preset.minBitrateBps else bitrateBps,
            if (adaptiveBitrateEnabled) preset.maxBitrateBps else bitrateBps,
            clientCount, retiredVideoDrops + metrics.sumOf { it.droppedVideoFrames },
            retiredAudioDrops + metrics.sumOf { it.droppedAudioPackets }, lastVideoFrameAtMs?.let { (now - it).coerceAtLeast(0) })
        synchronized(statusLock) {
            if (activeInstance === this) {
                isRunning = running
                connectedClients = clientCount
                currentFps = measuredFps
                lastError = captureError
                statusSnapshot = publishedSnapshot
            }
        }
        sequence++
        val message = statusJson(now)
        clients.values.forEach { it.sendControl(message, now) }
    }

    private fun broadcastInfo() {
        val message = infoJson()
        val now = SystemClock.elapsedRealtime()
        clients.values.forEach { it.sendControl(message, now) }
    }

    private fun failCapture(message: String, videoFailure: Boolean = false, serverFailure: Boolean = false) {
        captureError = message.take(300)
        phase = StreamPhase.ERROR
        if (videoFailure) videoStatus = VideoStatus.ERROR
        if (serverFailure) serverStatus = ServerStatus.ERROR
        publishStatus()
        stopStreaming(preserveError = true)
        stopSelf(sessionStartId)
    }

    private fun stopStreaming(preserveError: Boolean = phase == StreamPhase.ERROR) {
        running = false
        sessionGeneration++
        captureHandler?.removeCallbacks(heartbeat)
        measuredFps = 0
        if (serverStatus != ServerStatus.ERROR) serverStatus = ServerStatus.STOPPED
        if (videoStatus != VideoStatus.ERROR) videoStatus = VideoStatus.STOPPED
        if (!preserveError || audioStatus == AudioStatus.ACTIVE || audioStatus == AudioStatus.STARTING) audioStatus = AudioStatus.STOPPED
        if (!preserveError) { phase = StreamPhase.STOPPED; captureError = null; audioMessage = null }
        // Queue the final state while viewers still exist. Normal/error shutdown
        // then uses a close handshake, allowing this state to reach the PC.
        publishStatus()
        try { displayManager?.unregisterDisplayListener(displayListener) } catch (_: Exception) {}
        displayManager = null
        stopAudio()
        stopEncoder()
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        try { projectionCallback?.let { mediaProjection?.unregisterCallback(it) } } catch (_: Exception) {}
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null
        projectionCallback = null
        clients.values.forEach { client ->
            val metrics = client.metrics()
            retiredVideoDrops += metrics.droppedVideoFrames
            retiredAudioDrops += metrics.droppedAudioPackets
            client.finish(if (preserveError) 1011 else 1000,
                if (preserveError) "Perekaman gagal; mulai ulang dari HP" else "Mirroring dihentikan dari HP")
        }
        try { wsServer?.stop(300) } catch (_: Exception) {}
        clients.clear()
        wsServer = null
        measuredFps = 0
        clientCount = 0
        resizeScheduled = false
        publishStatus()
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    override fun onDestroy() {
        destroying = true
        captureHandler?.post {
            stopStreaming()
            captureThread?.quitSafely()
            captureHandler = null
            captureThread = null
            synchronized(statusLock) { if (activeInstance === this) activeInstance = null }
        }
        super.onDestroy()
    }

    private fun createNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Mirror Euy Screen Capture", NotificationManager.IMPORTANCE_LOW))
        return NotificationCompat.Builder(this, CHANNEL_ID).setContentTitle("Mirror Euy Aktif (H.264)")
            .setContentText("${preset.name} · target $targetFps FPS · port $WS_PORT")
            .setSmallIcon(android.R.drawable.ic_menu_camera).setOngoing(true).build()
    }

    inner class StreamWebSocketServer(address: InetSocketAddress) : WebSocketServer(address,
        listOf(Draft_6455(emptyList(), MAX_CLIENT_MESSAGE_BYTES))) {
        override fun onOpen(conn: WebSocket?, handshake: ClientHandshake?) {
            if (conn == null) return
            if (connections.size > MAX_CLIENTS) { conn.closeConnection(1013, "Maksimal $MAX_CLIENTS PC per sesi"); return }
            captureHandler?.post {
                if (!running || wsServer !== this@StreamWebSocketServer || !conn.isOpen) { conn.closeConnection(1001, "Sesi berakhir"); return@post }
                val client = WebSocketMediaClient(conn, preset)
                clients[conn] = client
                client.sendControl(infoJson(), SystemClock.elapsedRealtime())
                publishStatus()
                requestSyncFrame()
            }
        }

        override fun onClose(conn: WebSocket?, code: Int, reason: String?, remote: Boolean) {
            if (conn == null) return
            captureHandler?.post {
                val client = clients.remove(conn) ?: return@post
                val metrics = client.metrics()
                retiredVideoDrops += metrics.droppedVideoFrames
                retiredAudioDrops += metrics.droppedAudioPackets
                if (clients.isEmpty()) measuredFps = 0
                publishStatus()
            }
        }

        override fun onMessage(conn: WebSocket?, message: String?) {
            if (conn == null || message == null) return
            if (message.length > MAX_CLIENT_MESSAGE_BYTES) { conn.closeConnection(1009, "Pesan terlalu besar"); return }
            val client = clients[conn] ?: return
            if (!client.acceptCommand(SystemClock.elapsedRealtime())) return
            val type = try { JSONObject(message).optString("type") } catch (_: Exception) { return }
            if (type != "ping" && type != "resync") return
            captureHandler?.post {
                if (!running || clients[conn] !== client) return@post
                if (type == "resync") { client.markNeedsKeyframe(); requestSyncFrame() }
                client.sendControl(statusJson(SystemClock.elapsedRealtime()), SystemClock.elapsedRealtime())
            }
        }

        override fun onMessage(conn: WebSocket?, bytes: java.nio.ByteBuffer?) {
            conn?.closeConnection(1008, "Viewer tidak dapat mengirim media")
        }

        override fun onError(conn: WebSocket?, ex: Exception?) {
            if (conn != null) { conn.closeConnection(1011, "Koneksi terputus"); return }
            captureHandler?.post {
                if (running && wsServer === this@StreamWebSocketServer) {
                    failCapture("Server mirroring gagal: ${ex?.message ?: "port tidak tersedia"}", serverFailure = true)
                }
            }
        }

        override fun onStart() {
            captureHandler?.post {
                if (running && wsServer === this@StreamWebSocketServer) { serverStatus = ServerStatus.READY; publishStatus() }
            }
        }
    }
}
