package com.mirroreuy.app

import org.java_websocket.WebSocket
import org.java_websocket.WebSocketImpl

data class ClientMediaMetrics(
    val waitingForKeyframe: Boolean,
    val hasVideo: Boolean,
    val droppedVideoFrames: Long,
    val droppedAudioPackets: Long,
)

/** All application producers share this lock; the socket writer remains independent. */
class WebSocketMediaClient(private val socket: WebSocket, private val preset: StreamPreset) {
    private val lock = Any()
    private val pressure = ClientBackpressure(preset)
    private var deliveredVideo = false
    private var congested = false
    private var lastCommandAtMs: Long? = null

    // Java-WebSocket 1.5.7 has no bufferedAmount API. outQueue is public; inspect
    // capacities only because its writer changes positions while writing. Never
    // remove queued buffers: the head can be a partly transmitted WS frame.
    // Admission bounds this queue, not all transport memory: the independent
    // writer can also retain one just-dequeued frame, plus the OS socket buffer.
    private fun queuedBytesLocked(): Long {
        val implementation = socket as? WebSocketImpl ?: return Long.MAX_VALUE
        var bytes = 0L
        for (buffer in implementation.outQueue) {
            bytes += buffer.capacity()
            if (bytes > preset.maxQueuedBytes) break
        }
        return bytes
    }

    fun queuedBytes(): Long = synchronized(lock) { queuedBytesLocked() }

    fun sendVideo(packet: ByteArray, keyframe: Boolean, nowMs: Long): MediaDecision = synchronized(lock) {
        if (!socket.isOpen) return@synchronized MediaDecision.CLOSE
        val queued = queuedBytesLocked()
        val decision = pressure.videoDecision(queued, packet.size, keyframe, nowMs)
        if (decision != MediaDecision.SEND) {
            if (queued > preset.resumeQueueBytes || packet.size > preset.maxMediaPacketBytes) congested = true
            if (decision == MediaDecision.CLOSE) closeLocked("Antrean video penuh; hubungkan kembali dengan kualitas lebih rendah")
            return@synchronized decision
        }
        try {
            socket.send(packet)
            deliveredVideo = true
            MediaDecision.SEND
        } catch (_: Exception) {
            closeLocked("Koneksi video terputus")
            MediaDecision.CLOSE
        }
    }

    fun sendAudio(packet: ByteArray, nowMs: Long): MediaDecision = synchronized(lock) {
        if (!socket.isOpen) return@synchronized MediaDecision.CLOSE
        val decision = pressure.audioDecision(queuedBytesLocked(), packet.size, nowMs)
        if (decision != MediaDecision.SEND) {
            congested = true
            if (decision == MediaDecision.CLOSE) closeLocked("Antrean audio penuh; hubungkan kembali")
            return@synchronized decision
        }
        try { socket.send(packet); MediaDecision.SEND }
        catch (_: Exception) { closeLocked("Koneksi audio terputus"); MediaDecision.CLOSE }
    }

    fun sendControl(message: String, nowMs: Long): Boolean = synchronized(lock) {
        if (!socket.isOpen) return@synchronized false
        val queued = queuedBytesLocked()
        if (pressure.observeQueue(queued, nowMs)) {
            closeLocked("Koneksi terlalu lambat; hubungkan kembali")
            return@synchronized false
        }
        if (!pressure.canSendControl(queued, message.toByteArray(Charsets.UTF_8).size)) return@synchronized false
        try { socket.send(message); true }
        catch (_: Exception) { closeLocked("Koneksi terputus"); false }
    }

    fun checkCongestion(nowMs: Long): Boolean = synchronized(lock) {
        if (!socket.isOpen) return@synchronized false
        val queued = queuedBytesLocked()
        if (queued >= preset.videoQueueBytes) congested = true
        if (pressure.observeQueue(queued, nowMs)) closeLocked("Koneksi terlalu lambat; hubungkan kembali")
        val observed = congested
        congested = false
        observed
    }

    fun markNeedsKeyframe() = synchronized(lock) { pressure.markNeedsKeyframe(); deliveredVideo = false }

    fun acceptCommand(nowMs: Long): Boolean = synchronized(lock) {
        val previous = lastCommandAtMs
        if (previous != null && nowMs - previous < 250) return@synchronized false
        lastCommandAtMs = nowMs
        true
    }

    fun metrics(): ClientMediaMetrics = synchronized(lock) {
        ClientMediaMetrics(pressure.waitingForKeyframe, deliveredVideo,
            pressure.droppedVideoFrames, pressure.droppedAudioPackets)
    }

    fun close(reason: String) = synchronized(lock) { closeLocked(reason) }

    /** Normal/fatal shutdown may flush its final status and close code first. */
    fun finish(code: Int, reason: String) = synchronized(lock) {
        deliveredVideo = false
        try { socket.close(code, reason.take(100)) } catch (_: Exception) { closeLocked(reason) }
    }

    private fun closeLocked(reason: String) {
        deliveredVideo = false
        // An ordinary close handshake can itself wait behind a stalled queue.
        try { socket.closeConnection(1013, reason) } catch (_: Exception) {}
    }
}
