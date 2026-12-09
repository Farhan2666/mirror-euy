package com.mirroreuy.app

enum class StreamPhase { STOPPED, STARTING, READY, STREAMING, ERROR }
enum class ServerStatus { STOPPED, STARTING, READY, ERROR }
enum class VideoStatus { STOPPED, STARTING, ACTIVE, ERROR }
enum class AudioStatus { STOPPED, STARTING, ACTIVE, PERMISSION_DENIED, UNSUPPORTED, ERROR }

/** One immutable snapshot keeps the Activity's status and metrics consistent. */
data class CaptureStatusSnapshot(
    val phase: StreamPhase = StreamPhase.STOPPED,
    val serverStatus: ServerStatus = ServerStatus.STOPPED,
    val videoStatus: VideoStatus = VideoStatus.STOPPED,
    val audioStatus: AudioStatus = AudioStatus.STOPPED,
    val audioMessage: String? = null,
    val error: String? = null,
    val preset: String = "balanced",
    val fps: Int = 0,
    val targetFps: Int = 60,
    val bitrateBps: Int = 0,
    val minBitrateBps: Int = 0,
    val maxBitrateBps: Int = 0,
    val clients: Int = 0,
    val droppedVideoFrames: Long = 0,
    val droppedAudioPackets: Long = 0,
    val lastVideoFrameAgeMs: Long? = null,
)
