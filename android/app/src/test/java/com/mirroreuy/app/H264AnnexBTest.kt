package com.mirroreuy.app

import org.junit.Assert.*
import org.junit.Test

class H264AnnexBTest {
    private val sps = byteArrayOf(0x67, 0x42, 0xe0.toByte(), 0x1f, 0x80.toByte())
    private val pps = byteArrayOf(0x68, 0xce.toByte(), 0x06, 0x80.toByte())
    private val idr = byteArrayOf(0x65, 0x88.toByte(), 0x84.toByte())
    private val aud = byteArrayOf(0x09, 0xf0.toByte())
    private val sei = byteArrayOf(0x06, 0x80.toByte())

    private fun annex(vararg nals: ByteArray): ByteArray = nals.fold(byteArrayOf()) { output, nal ->
        output + byteArrayOf(0, 0, 0, 1) + nal
    }
    private fun packet(vararg nals: ByteArray): ByteArray = byteArrayOf(3) + annex(*nals)

    @Test fun cachedParametersMakeRecoveryIdrSelfContained() {
        val cache = H264ParameterCache()
        val config = cache.inspect(annex(sps, pps))
        assertFalse(config.hasPicture)
        assertNull(cache.videoPacket(config))
        val key = cache.inspect(annex(idr))
        assertTrue(key.keyframe)
        assertArrayEquals(packet(sps, pps, idr), cache.videoPacket(key))
        cache.clear()
        assertNull(cache.videoPacket(cache.inspect(annex(idr))))
    }

    @Test fun audStaysFirstAndMissingPpsFollowsSpsAndExtension() {
        val cache = H264ParameterCache()
        cache.inspect(annex(sps, pps))
        assertArrayEquals(packet(aud, sps, pps, sei, idr), cache.videoPacket(cache.inspect(annex(aud, sei, idr))))
        val extension = byteArrayOf(0x6d, 0x80.toByte())
        assertArrayEquals(packet(aud, sps, extension, pps, sei, idr),
            cache.videoPacket(cache.inspect(annex(aud, sps, extension, sei, idr))))
        assertArrayEquals(packet(aud, sps, pps, idr), cache.videoPacket(cache.inspect(annex(aud, sps, pps, idr))))
    }

    @Test fun mainOrHighProfileIsRejectedBeforeLegacyDecoderReceivesIt() {
        for (profile in listOf(77, 100)) {
            val badSps = sps.copyOf().also { it[1] = profile.toByte() }
            val error = assertThrows(IllegalArgumentException::class.java) {
                H264ParameterCache().inspect(annex(badSps, pps, idr))
            }
            assertTrue(error.message!!.contains("Baseline"))
        }
    }

    @Test fun rawCodecParametersAreAcceptedOnlyWhenExplicitlyAllowed() {
        val cache = H264ParameterCache()
        assertThrows(IllegalArgumentException::class.java) { cache.inspect(sps) }
        cache.inspect(sps, allowRawParameter = true)
        cache.inspect(pps, allowRawParameter = true)
        assertArrayEquals(packet(sps, pps, idr), cache.videoPacket(cache.inspect(annex(idr))))
    }

    @Test fun frameLimitsIncludeInjectedParametersAndBinaryTag() {
        val cache = H264ParameterCache(24)
        cache.inspect(annex(sps, pps))
        assertThrows(IllegalArgumentException::class.java) { cache.videoPacket(cache.inspect(annex(idr))) }
        assertThrows(IllegalArgumentException::class.java) { cache.inspect(ByteArray(25)) }
        assertThrows(IllegalArgumentException::class.java) { cache.inspect(byteArrayOf(0, 0, 1)) }
    }

    @Test fun cachedParametersOwnTheirBytesAndDeltaPacketsRemainCompatible() {
        val cache = H264ParameterCache()
        val config = annex(sps, pps)
        cache.inspect(config)
        config.fill(0)
        assertArrayEquals(packet(sps, pps, idr), cache.videoPacket(cache.inspect(annex(idr))))
        val delta = byteArrayOf(0x41, 0x09)
        val unit = cache.inspect(annex(delta))
        assertFalse(unit.keyframe)
        assertArrayEquals(packet(delta), cache.videoPacket(unit))
    }
}
