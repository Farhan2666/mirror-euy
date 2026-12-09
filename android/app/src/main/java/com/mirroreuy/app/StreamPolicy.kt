package com.mirroreuy.app

/** Encoder targets and per-viewer limits. Queue limits include WebSocket framing. */
data class StreamPreset(
    val name: String,
    val initialBitrateBps: Int,
    val minBitrateBps: Int,
    val maxBitrateBps: Int,
    val iFrameIntervalSeconds: Int,
    val videoQueueBytes: Long,
    val resumeQueueBytes: Long,
    val audioQueueBytes: Long,
    val maxQueuedBytes: Long,
    val maxMediaPacketBytes: Int,
) {
    companion object {
        fun forSettings(name: String, shortEdge: Int, fps: Int): StreamPreset {
            val game = name.equals("game", ignoreCase = true)
            val tier = when {
                shortEdge >= 1000 -> if (game) 8_000_000 else 12_000_000
                shortEdge >= 700 -> if (game) 5_000_000 else 8_000_000
                else -> if (game) 3_000_000 else 5_000_000
            }
            // Lower frame rates need fewer bits, while each keyframe still needs
            // adequate quality. Keep 60% of the 60 FPS budget at 15 FPS.
            val frameRate = fps.coerceIn(15, 60)
            val maximum = (tier.toLong() * (105 + 2 * frameRate) / 225).toInt()
            val softLimit = (if (game) 128L else 256L) * 1024
            val hardLimit = 2L * 1024 * 1024
            return StreamPreset(
                name = if (game) "game" else "balanced",
                initialBitrateBps = maximum,
                minBitrateBps = (maximum / 4).coerceAtLeast(500_000),
                maxBitrateBps = maximum,
                iFrameIntervalSeconds = if (game) 1 else 2,
                videoQueueBytes = softLimit,
                resumeQueueBytes = (if (game) 16L else 32L) * 1024,
                audioQueueBytes = softLimit + 64L * 1024,
                maxQueuedBytes = hardLimit,
                maxMediaPacketBytes = (hardLimit - WEBSOCKET_HEADER_BYTES).toInt(),
            )
        }
    }
}

enum class MediaDecision { SEND, DROP, CLOSE }

private const val WEBSOCKET_HEADER_BYTES = 10L
private const val MAX_CONTROL_PACKET_BYTES = 4096
private const val CONTROL_QUEUE_BYTES = 64L * 1024
private const val CONGESTION_TIMEOUT_MS = 5000L

/**
 * Call under the viewer's send lock using monotonic time. This class only admits
 * new complete messages; it never removes bytes already handed to WebSocket.
 * packetBytes includes the media type byte, but excludes the WebSocket header.
 */
class ClientBackpressure(private val preset: StreamPreset) {
    var waitingForKeyframe: Boolean = true
        private set
    var droppedVideoFrames: Long = 0
        private set
    var droppedAudioPackets: Long = 0
        private set
    private var congestedSinceMs: Long? = null

    fun markNeedsKeyframe() {
        waitingForKeyframe = true
    }

    fun videoDecision(
        queuedBytes: Long,
        packetBytes: Int,
        keyframe: Boolean,
        nowMs: Long,
    ): MediaDecision {
        val queued = queuedBytes.coerceAtLeast(0)
        if (queued > preset.maxQueuedBytes || packetBytes > preset.maxMediaPacketBytes
            || observeQueue(queued, nowMs)) {
            return dropVideo(MediaDecision.CLOSE)
        }
        if (packetBytes <= 0 || (waitingForKeyframe && !keyframe)) {
            return dropVideo(MediaDecision.DROP)
        }
        val total = queued + packetBytes + WEBSOCKET_HEADER_BYTES
        val recovering = waitingForKeyframe && queued > preset.resumeQueueBytes
        val exceedsSoftLimit = total > preset.videoQueueBytes && queued > preset.resumeQueueBytes
        if (recovering || exceedsSoftLimit || total > preset.maxQueuedBytes) {
            noteCongestion(nowMs)
            return dropVideo(MediaDecision.DROP)
        }
        // A single larger frame may burst above the soft limit only after the
        // queue has drained; even that frame must fit the absolute byte limit.
        if (keyframe) waitingForKeyframe = false
        return MediaDecision.SEND
    }

    fun audioDecision(queuedBytes: Long, packetBytes: Int, nowMs: Long): MediaDecision {
        val queued = queuedBytes.coerceAtLeast(0)
        if (queued > preset.maxQueuedBytes || packetBytes > preset.maxMediaPacketBytes
            || observeQueue(queued, nowMs)) {
            droppedAudioPackets++
            return MediaDecision.CLOSE
        }
        if (packetBytes <= 0 || queued + packetBytes + WEBSOCKET_HEADER_BYTES > preset.audioQueueBytes
            || queued + packetBytes + WEBSOCKET_HEADER_BYTES > preset.maxQueuedBytes) {
            droppedAudioPackets++
            if (queued > preset.resumeQueueBytes) noteCongestion(nowMs)
            return MediaDecision.DROP
        }
        return MediaDecision.SEND
    }

    fun canSendControl(queuedBytes: Long, packetBytes: Int): Boolean {
        if (packetBytes !in 1..MAX_CONTROL_PACKET_BYTES || queuedBytes > preset.maxQueuedBytes) return false
        val total = queuedBytes.coerceAtLeast(0) + packetBytes + WEBSOCKET_HEADER_BYTES
        return total <= CONTROL_QUEUE_BYTES && total <= preset.maxQueuedBytes
    }

    /** Hysteresis preserves a congestion deadline until the queue really drains. */
    fun observeQueue(queuedBytes: Long, nowMs: Long): Boolean {
        if (queuedBytes > preset.maxQueuedBytes) return true
        if (queuedBytes <= preset.resumeQueueBytes) {
            congestedSinceMs = null
            return false
        }
        if (queuedBytes >= preset.videoQueueBytes) noteCongestion(nowMs)
        val since = congestedSinceMs ?: return false
        return nowMs >= since && nowMs - since >= CONGESTION_TIMEOUT_MS
    }

    private fun noteCongestion(nowMs: Long) {
        if (congestedSinceMs == null) congestedSinceMs = nowMs
    }

    private fun dropVideo(decision: MediaDecision): MediaDecision {
        waitingForKeyframe = true
        droppedVideoFrames++
        return decision
    }
}

class KeyframeRequestLimiter(private val intervalMs: Long = 1000) {
    init { require(intervalMs > 0) }
    private var lastGrantedAtMs: Long? = null

    fun tryAcquire(nowMs: Long): Boolean {
        val previous = lastGrantedAtMs
        if (previous != null && (nowMs < previous || nowMs - previous < intervalMs)) return false
        lastGrantedAtMs = nowMs
        return true
    }
}

/** Fast bounded reduction, then slow recovery after a genuinely healthy interval. */
class AdaptiveBitrateController(private val preset: StreamPreset) {
    var currentBitrateBps: Int = preset.initialBitrateBps
        private set
    private var lastChangedAtMs: Long? = null
    private var healthySinceMs: Long? = null

    fun update(nowMs: Long, congested: Boolean, hasViewers: Boolean): Int? {
        if (!hasViewers) {
            healthySinceMs = null
            return null
        }
        val lastChanged = lastChangedAtMs
        val next = if (congested) {
            healthySinceMs = null
            if (lastChanged != null && (nowMs < lastChanged || nowMs - lastChanged < 1000)) return null
            (currentBitrateBps.toLong() * 80 / 100).toInt().coerceAtLeast(preset.minBitrateBps)
        } else {
            val healthySince = healthySinceMs ?: nowMs.also { healthySinceMs = it }
            if (nowMs < healthySince || nowMs - healthySince < 5000) return null
            if (lastChanged != null && (nowMs < lastChanged || nowMs - lastChanged < 3000)) return null
            (currentBitrateBps.toLong() * 110 / 100).coerceAtMost(preset.maxBitrateBps.toLong()).toInt()
        }
        if (next == currentBitrateBps) return null
        currentBitrateBps = next
        lastChangedAtMs = nowMs
        return next
    }

    /** Keep cooldown after a rejected MediaCodec update instead of retrying every frame. */
    fun resetTo(actualBitrateBps: Int) {
        currentBitrateBps = actualBitrateBps.coerceIn(preset.minBitrateBps, preset.maxBitrateBps)
        healthySinceMs = null
    }
}
