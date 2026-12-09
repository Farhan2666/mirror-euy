package com.mirroreuy.app

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.channels.SocketChannel
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.java_websocket.WebSocket
import org.java_websocket.WebSocketImpl
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Real TCP and Java-WebSocket framing; no replacement or mutation of outQueue. */
class WebSocketMediaClientTest {
    private val preset = StreamPreset.forSettings("balanced", 720, 60)

    @Test fun legacyBinaryTagsAndStatusArriveIntactBeforeNormalCloseHandshake() {
        Loopback(preset).use { connection ->
            val media = connection.media
            val key = byteArrayOf(3, 0, 0, 0, 1, 0x65, 0x11)
            val delta = byteArrayOf(3, 0, 0, 0, 1, 0x41, 0x22)
            val audio = byteArrayOf(2, 0x34, 0x12, 0x78, 0x56)
            val status = "{\"type\":\"status\",\"state\":\"STREAMING\"}"

            assertEquals(MediaDecision.DROP, media.sendVideo(delta, false, 0))
            assertEquals(MediaDecision.SEND, media.sendVideo(key, true, 1))
            assertEquals(MediaDecision.SEND, media.sendAudio(audio, 2))
            assertTrue(media.sendControl(status, 3))
            assertEquals(MediaDecision.SEND, media.sendVideo(delta, false, 4))
            connection.peer.assertFrame(2, key)
            connection.peer.assertFrame(2, audio)
            connection.peer.assertFrame(1, status.toByteArray(Charsets.UTF_8))
            connection.peer.assertFrame(2, delta)

            val stopped = "{\"type\":\"status\",\"state\":\"STOPPED\"}"
            assertTrue(media.sendControl(stopped, 5))
            media.finish(1000, "Selesai")
            connection.peer.assertFrame(1, stopped.toByteArray(Charsets.UTF_8))
            val close = connection.peer.readFrame()
            assertEquals(8, close.opcode)
            assertTrue(close.payload.size >= 2)
            assertEquals(1000, ByteBuffer.wrap(close.payload).short.toInt() and 0xffff)
            connection.peer.replyClose(close.payload)
            awaitCondition { !connection.server.connection.isOpen }
            assertTrue(connection.server.errors.toString(), connection.server.errors.isEmpty())
        }
    }

    @Test fun realSlowPeerBoundsAllProducersAndRecoversWithoutTruncatingTheQueuedFrame() {
        Loopback(preset).use { connection ->
            val media = connection.media
            val largeKey = largeKeyframe()
            val delta = byteArrayOf(3, 0, 0, 0, 1, 0x41, 0x33)
            val recoveredKey = byteArrayOf(3, 0, 0, 0, 1, 0x65, 0x44)
            val audio = ByteArray(4097).apply { this[0] = 2 }
            assertEquals(MediaDecision.SEND, media.sendVideo(largeKey, true, 0))
            connection.awaitPartiallyWrittenFrame()
            assertTrue(media.queuedBytes() > preset.videoQueueBytes)
            assertTrue(media.queuedBytes() <= preset.maxQueuedBytes)

            // Three real producers contend on the wrapper lock while the peer
            // deliberately stops reading an already-started WebSocket frame.
            val producers = Executors.newFixedThreadPool(3)
            try {
                val results = listOf(
                    producers.submit {
                        repeat(150) {
                            val packet = if (it % 5 == 0) largeKey else delta
                            assertEquals(MediaDecision.DROP, media.sendVideo(packet, it % 5 == 0, 100))
                            assertTrue(media.queuedBytes() <= preset.maxQueuedBytes)
                        }
                    },
                    producers.submit {
                        repeat(150) {
                            assertEquals(MediaDecision.DROP, media.sendAudio(audio, 100))
                            assertTrue(media.queuedBytes() <= preset.maxQueuedBytes)
                        }
                    },
                    producers.submit {
                        repeat(150) {
                            assertFalse(media.sendControl("{\"type\":\"status\"}", 100))
                            assertTrue(media.queuedBytes() <= preset.maxQueuedBytes)
                        }
                    },
                )
                for (result in results) result.get(3, TimeUnit.SECONDS)
            } finally {
                producers.shutdownNow()
                assertTrue("producer threads must terminate", producers.awaitTermination(1, TimeUnit.SECONDS))
            }
            assertTrue(media.metrics().waitingForKeyframe)
            assertEquals(150L, media.metrics().droppedVideoFrames)
            assertEquals(150L, media.metrics().droppedAudioPackets)

            // Resuming the reader must deliver the entire original frame. A
            // queue.clear()/head replacement would truncate or corrupt it.
            connection.peer.assertFrame(2, largeKey)
            awaitCondition { media.queuedBytes() == 0L }
            assertEquals(MediaDecision.DROP, media.sendVideo(delta, false, 200))
            assertEquals(MediaDecision.SEND, media.sendVideo(recoveredKey, true, 201))
            assertEquals(MediaDecision.SEND, media.sendVideo(delta, false, 202))
            connection.peer.assertFrame(2, recoveredKey)
            connection.peer.assertFrame(2, delta)
            assertFalse(media.metrics().waitingForKeyframe)
            assertTrue(connection.server.connection.isOpen)
            assertTrue(connection.server.errors.toString(), connection.server.errors.isEmpty())
        }
    }

    @Test fun briefLargeKeyframeBurstPreservesDeltaChainWithoutRequestingAnotherIdr() {
        for ((keyBytes, pauseMs) in listOf(384 * 1024 to 16L, 512 * 1024 to 33L)) {
            Loopback(preset).use { connection ->
                val media = connection.media
                val key = largeKeyframe().copyOf(keyBytes)
                val delta = ByteArray(16 * 1024) { 0x22 }.apply {
                    this[0] = 3
                    this[1] = 0
                    this[2] = 0
                    this[3] = 0
                    this[4] = 1
                    this[5] = 0x41
                }
                assertEquals(MediaDecision.SEND, media.sendVideo(key, true, 0))
                // A normal one-frame read delay leaves a partly transmitted
                // IDR above the soft limit, but comfortably below the hard cap.
                Thread.sleep(pauseMs)
                connection.awaitPartiallyWrittenFrame()
                assertTrue(media.queuedBytes() > preset.videoQueueBytes)
                assertTrue(media.queuedBytes() + delta.size + 10 <= preset.maxQueuedBytes)
                assertEquals(MediaDecision.SEND, media.sendVideo(delta, false, pauseMs))
                assertFalse("a brief keyframe burst is not sustained congestion", media.checkCongestion(pauseMs))
                connection.peer.assertFrame(2, key)
                connection.peer.assertFrame(2, delta)
                awaitCondition { media.queuedBytes() == 0L }
                assertFalse(media.checkCongestion(pauseMs + 100))

                // No replacement keyframe is supplied: the original reference
                // chain remains usable after the transient queue has drained.
                repeat(10) { index ->
                    Thread.sleep(16)
                    assertEquals(MediaDecision.SEND, media.sendVideo(delta, false, pauseMs + 116 + index * 16))
                    connection.peer.assertFrame(2, delta)
                }
                assertFalse(media.metrics().waitingForKeyframe)
                assertEquals(0L, media.metrics().droppedVideoFrames)
                assertTrue(connection.server.errors.toString(), connection.server.errors.isEmpty())
            }
        }
    }

    @Test fun sustainedRealCongestionClosesImmediatelyAtDeadlineAndCommandsHaveACooldown() {
        Loopback(preset).use { connection ->
            val media = connection.media
            assertTrue(media.acceptCommand(0))
            assertFalse(media.acceptCommand(0))
            assertFalse(media.acceptCommand(249))
            assertTrue(media.acceptCommand(250))
            assertEquals(MediaDecision.SEND, media.sendVideo(largeKeyframe(), true, 0))
            connection.awaitPartiallyWrittenFrame()
            assertFalse(media.checkCongestion(0))
            assertFalse(media.checkCongestion(999))
            assertTrue(media.checkCongestion(1000))
            assertTrue(media.checkCongestion(4999))
            assertTrue(connection.server.connection.isOpen)
            assertTrue(media.checkCongestion(5000))
            assertFalse(connection.server.connection.isOpen)
            assertEquals(MediaDecision.CLOSE, media.sendAudio(byteArrayOf(2, 0, 0, 0, 0), 5001))
            assertFalse(media.sendControl("{}", 5001))
        }
    }

    private fun largeKeyframe(): ByteArray = ByteArray(preset.maxMediaPacketBytes) {
        ((it * 31 + 7) and 0xff).toByte()
    }.apply {
        this[0] = 3
        this[1] = 0
        this[2] = 0
        this[3] = 0
        this[4] = 1
        this[5] = 0x65
    }

    private class Loopback(preset: StreamPreset) : Closeable {
        val server = TestServer(preset)
        val peer: RawPeer
        val media: WebSocketMediaClient get() = server.media

        init {
            server.connectionLostTimeout = 0
            server.start()
            var openedPeer: RawPeer? = null
            try {
                assertTrue("loopback server must start", server.started.await(3, TimeUnit.SECONDS))
                assertTrue(server.errors.toString(), server.errors.isEmpty())
                val connectedPeer = RawPeer(server.port)
                openedPeer = connectedPeer
                peer = connectedPeer
                assertTrue("real WebSocket must open", server.opened.await(3, TimeUnit.SECONDS))
                awaitCondition { media.queuedBytes() == 0L }
            } catch (error: Throwable) {
                try { openedPeer?.close() } finally { server.stop(1000) }
                throw error
            }
        }

        fun awaitPartiallyWrittenFrame() {
            awaitCondition {
                val head = server.connection.outQueue.peek()
                head != null && head.position() > 0 && head.hasRemaining()
            }
        }

        override fun close() {
            try { peer.close() } finally { server.stop(1000) }
        }
    }

    private class TestServer(private val preset: StreamPreset) :
        WebSocketServer(InetSocketAddress("127.0.0.1", 0), 1) {
        val started = CountDownLatch(1)
        val opened = CountDownLatch(1)
        val errors = ConcurrentLinkedQueue<Exception>()
        lateinit var connection: WebSocketImpl
        lateinit var media: WebSocketMediaClient

        override fun onStart() { started.countDown() }

        override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
            connection = conn as WebSocketImpl
            (connection.channel as SocketChannel).socket().sendBufferSize = 4096
            media = WebSocketMediaClient(conn, preset)
            opened.countDown()
        }

        override fun onClose(conn: WebSocket, code: Int, reason: String, remote: Boolean) {}
        override fun onMessage(conn: WebSocket, message: String) {}
        override fun onError(conn: WebSocket?, ex: Exception) {
            errors.add(ex)
            if (conn == null) started.countDown()
        }
    }

    private data class Frame(val opcode: Int, val payload: ByteArray)

    private class RawPeer(port: Int) : Closeable {
        private val socket = Socket()
        private val input: DataInputStream

        init {
            socket.receiveBufferSize = 64 * 1024
            socket.tcpNoDelay = true
            socket.soTimeout = 500
            try {
                socket.connect(InetSocketAddress("127.0.0.1", port), 2000)
                input = DataInputStream(socket.getInputStream())
                val request = "GET / HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
                    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                socket.getOutputStream().write(request.toByteArray(Charsets.US_ASCII))
                val header = ByteArrayOutputStream()
                while (header.size() < 8192) {
                    header.write(input.readUnsignedByte())
                    if (header.toString("US-ASCII").endsWith("\r\n\r\n")) break
                }
                assertTrue(header.toString("US-ASCII"), header.toString("US-ASCII").startsWith("HTTP/1.1 101"))
                assertTrue(header.toString("US-ASCII").endsWith("\r\n\r\n"))
            } catch (error: Throwable) {
                socket.close()
                throw error
            }
        }

        fun assertFrame(opcode: Int, payload: ByteArray) {
            val frame = readFrame()
            assertEquals(opcode, frame.opcode)
            assertArrayEquals(payload, frame.payload)
        }

        fun readFrame(): Frame {
            val first = input.readUnsignedByte()
            val second = input.readUnsignedByte()
            assertEquals("application send must remain one complete frame", 0x80, first and 0xf0)
            assertEquals("server frames are unmasked", 0, second and 0x80)
            val length = when (val size = second and 0x7f) {
                126 -> input.readUnsignedShort().toLong()
                127 -> input.readLong()
                else -> size.toLong()
            }
            assertTrue("bounded frame length: $length", length in 0..(2L * 1024 * 1024))
            val payload = ByteArray(length.toInt())
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(6)
            var offset = 0
            while (offset < payload.size) {
                assertTrue("complete queued frame must arrive before deadline", System.nanoTime() < deadline)
                try {
                    val count = input.read(payload, offset, payload.size - offset)
                    assertTrue("socket ended inside a WebSocket frame", count > 0)
                    offset += count
                } catch (_: SocketTimeoutException) {
                    // A paused TCP window may need a probe before the writer
                    // resumes; the absolute deadline bounds these short waits.
                }
            }
            return Frame(first and 0x0f, payload)
        }

        fun replyClose(payload: ByteArray) {
            require(payload.size <= 125)
            val mask = byteArrayOf(1, 2, 3, 4)
            val frame = ByteArray(6 + payload.size)
            frame[0] = 0x88.toByte()
            frame[1] = (0x80 or payload.size).toByte()
            mask.copyInto(frame, 2)
            payload.forEachIndexed { index, value -> frame[6 + index] = (value.toInt() xor mask[index % 4].toInt()).toByte() }
            socket.getOutputStream().write(frame)
        }

        override fun close() { socket.close() }
    }

    companion object {
        private fun awaitCondition(timeoutMs: Long = 3000, condition: () -> Boolean) {
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
            while (!condition()) {
                assertTrue("loopback condition did not become true", System.nanoTime() < deadline)
                Thread.sleep(5)
            }
        }
    }
}
