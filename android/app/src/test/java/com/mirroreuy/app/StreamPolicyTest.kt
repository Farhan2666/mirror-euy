package com.mirroreuy.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamPolicyTest {
    private val preset = StreamPreset.forSettings("balanced", 720, 60)

    @Test fun aShortIdrBurstDoesNotDiscardTheFollowingHealthyDeltaChain() {
        val policy = ClientBackpressure(preset)
        val keyBytes = 512 * 1024
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, keyBytes, true, 0))
        // A short TCP write delay still retains the admitted IDR's capacity.
        assertEquals(MediaDecision.SEND, policy.videoDecision(keyBytes + 10L, 16 * 1024, false, 33))
        for (frame in 1..10) {
            assertEquals(MediaDecision.SEND, policy.videoDecision(0, 16 * 1024, false, 62L + frame * 16))
        }
        assertFalse(policy.waitingForKeyframe)
        assertEquals(0L, policy.droppedVideoFrames)
    }

    @Test fun presetsPreserveOriginalImageQualityAndGopAtEverySelectedFrameRate() {
        for (edge in listOf(480, 720, 1080)) {
            for (fps in listOf(-1, 15, 30, 60, 1000)) {
                val game = StreamPreset.forSettings("GAME", edge, fps)
                val balanced = StreamPreset.forSettings("balanced", edge, fps)
                assertEquals("game", game.name)
                assertEquals(1, game.iFrameIntervalSeconds)
                assertEquals(1, balanced.iFrameIntervalSeconds)
                val originalBitrate = when (edge) { 1080 -> 12_000_000; 720 -> 8_000_000; else -> 5_000_000 }
                assertEquals(originalBitrate, game.initialBitrateBps)
                assertEquals(originalBitrate, balanced.initialBitrateBps)
                assertTrue(game.videoQueueBytes < balanced.videoQueueBytes)
                for (value in listOf(game, balanced)) {
                    assertTrue(value.minBitrateBps >= 500_000)
                    assertTrue(value.initialBitrateBps in value.minBitrateBps..value.maxBitrateBps)
                    assertTrue(value.resumeQueueBytes < value.videoQueueBytes)
                    assertTrue(value.videoQueueBytes < value.audioQueueBytes)
                    assertEquals(value.maxQueuedBytes, value.audioQueueBytes)
                    assertTrue(value.maxMediaPacketBytes + 10L <= value.maxQueuedBytes)
                }
            }
        }
        assertEquals(StreamPreset.forSettings("balanced", 720, 60), StreamPreset.forSettings("unknown", 720, 999))
        assertEquals(StreamPreset.forSettings("game", 720, 15), StreamPreset.forSettings("game", 720, -1))
        assertEquals(StreamPreset.forSettings("game", 720, 30).maxBitrateBps, StreamPreset.forSettings("game", 720, 60).maxBitrateBps)
    }

    @Test fun viewerStartsAtIdrAndNeverSendsDeltaAfterADroppedVideoFrame() {
        val policy = ClientBackpressure(preset)
        assertTrue(policy.waitingForKeyframe)
        assertEquals(MediaDecision.DROP, policy.videoDecision(0, 1000, false, 0))
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 1000, true, 1))
        assertFalse(policy.waitingForKeyframe)
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 1000, false, 2))
        assertEquals(MediaDecision.DROP, policy.videoDecision(preset.maxQueuedBytes - 500, 1000, false, 3))
        assertTrue(policy.waitingForKeyframe)
        assertEquals(MediaDecision.DROP, policy.videoDecision(0, 1000, false, 4))
        assertEquals(MediaDecision.DROP, policy.videoDecision(preset.resumeQueueBytes + 1, 1000, true, 5))
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 1000, true, 6))
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 1000, false, 7))
        assertEquals(4L, policy.droppedVideoFrames)
    }

    @Test fun explicitResyncAlsoGatesDeltaFrames() {
        val policy = ClientBackpressure(preset)
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 500, true, 0))
        policy.markNeedsKeyframe()
        assertEquals(MediaDecision.DROP, policy.videoDecision(0, 500, false, 1))
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 500, true, 2))
    }

    @Test fun admittedBurstAndItsDeltasShareTheHardBudgetWithoutUnnecessaryRecovery() {
        val policy = ClientBackpressure(preset)
        val largeIdr = preset.videoQueueBytes.toInt() * 2
        assertEquals(MediaDecision.SEND, policy.videoDecision(preset.resumeQueueBytes, largeIdr, true, 0))
        assertEquals(MediaDecision.SEND, policy.videoDecision(largeIdr.toLong(), largeIdr, true, 1))
        assertEquals(MediaDecision.SEND, policy.videoDecision(largeIdr * 2L, 16 * 1024, false, 1))
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, preset.maxMediaPacketBytes, true, 2))
        assertEquals(MediaDecision.DROP, policy.videoDecision(1, preset.maxMediaPacketBytes, true, 3))
        assertEquals(MediaDecision.CLOSE, policy.videoDecision(0, preset.maxMediaPacketBytes + 1, true, 4))
        assertEquals(MediaDecision.CLOSE, policy.videoDecision(preset.maxQueuedBytes + 1, 100, true, 5))
    }

    @Test fun audioSharesTheHardBudgetBehindAnIdrWithoutChangingVideoRecoveryState() {
        val policy = ClientBackpressure(preset)
        assertEquals(MediaDecision.SEND, policy.videoDecision(0, 1000, true, 0))
        assertEquals(MediaDecision.SEND, policy.audioDecision(preset.videoQueueBytes, 4097, 1))
        assertEquals(MediaDecision.SEND, policy.audioDecision(1024L * 1024, 4097, 1))
        assertEquals(MediaDecision.DROP, policy.audioDecision(preset.audioQueueBytes - 4097, 4097, 2))
        assertEquals(1L, policy.droppedAudioPackets)
        assertFalse(policy.waitingForKeyframe)
        assertEquals(MediaDecision.SEND, policy.audioDecision(0, 4097, 3))
        assertEquals(MediaDecision.CLOSE, policy.audioDecision(preset.maxQueuedBytes + 1, 4097, 4))
    }

    @Test fun controlMessagesCannotGrowAStoppedViewersBacklog() {
        val policy = ClientBackpressure(preset)
        assertTrue(policy.canSendControl(0, 4096))
        assertFalse(policy.canSendControl(0, 4097))
        assertFalse(policy.canSendControl(0, 0))
        assertTrue(policy.canSendControl(preset.maxQueuedBytes - 4096 - 10, 4096))
        assertFalse(policy.canSendControl(preset.maxQueuedBytes - 4096 - 9, 4096))
        assertTrue(policy.canSendControl(preset.videoQueueBytes, 100))
        assertFalse(policy.canSendControl(Long.MAX_VALUE, 100))
    }

    @Test fun continuousPressureAdaptsAfterOneSecondClosesAfterFiveAndResetsBelowSoftThreshold() {
        val policy = ClientBackpressure(preset)
        assertFalse(policy.observeQueue(preset.videoQueueBytes, 0))
        assertFalse(policy.hasSustainedPressure(0))
        assertFalse(policy.hasSustainedPressure(999))
        assertTrue(policy.hasSustainedPressure(1000))
        assertFalse(policy.observeQueue(preset.videoQueueBytes, 4999))
        assertTrue(policy.observeQueue(preset.videoQueueBytes, 5000))
        assertFalse(policy.observeQueue(preset.resumeQueueBytes, 5001))
        assertFalse(policy.hasSustainedPressure(5001))
        assertFalse(policy.observeQueue(preset.videoQueueBytes, 6000))
        assertFalse(policy.observeQueue(preset.resumeQueueBytes + 1, 10999))
        assertFalse(policy.observeQueue(preset.resumeQueueBytes + 1, 11000))
        assertFalse(policy.hasSustainedPressure(11000))
        assertFalse(policy.observeQueue(preset.videoQueueBytes, 12000))
        assertEquals(MediaDecision.CLOSE, policy.audioDecision(preset.videoQueueBytes, 100, 17000))
    }

    @Test fun waitingForAnIdrAloneIsNotSustainedNetworkCongestion() {
        val policy = ClientBackpressure(preset)
        val stuckQueue = preset.resumeQueueBytes + 1
        assertEquals(MediaDecision.DROP, policy.videoDecision(stuckQueue, 100, true, 0))
        assertFalse(policy.observeQueue(stuckQueue, 4999))
        assertFalse(policy.observeQueue(stuckQueue, 5000))
        assertFalse(policy.hasSustainedPressure(5000))
    }

    @Test fun repeatedBriefIdrBurstsDoNotReduceBitrateAtTheNextHeartbeat() {
        val policy = ClientBackpressure(preset)
        val bitrate = AdaptiveBitrateController(preset)
        for (second in 0L..10L) {
            val now = second * 1000
            assertFalse(policy.observeQueue(512L * 1024, now))
            assertFalse(policy.hasSustainedPressure(now))
            assertNull(bitrate.update(now, policy.hasSustainedPressure(now), true))
            assertFalse(policy.observeQueue(0, now + 60))
        }
        assertEquals(preset.initialBitrateBps, bitrate.currentBitrateBps)
    }

    @Test fun keyframeRequestsAreRateLimitedStartingAtTimeZero() {
        val limiter = KeyframeRequestLimiter()
        assertTrue(limiter.tryAcquire(0))
        assertFalse(limiter.tryAcquire(0))
        assertFalse(limiter.tryAcquire(999))
        assertTrue(limiter.tryAcquire(1000))
        assertFalse(limiter.tryAcquire(900))
        assertTrue(limiter.tryAcquire(2000))
    }

    @Test fun adaptiveBitrateDropsAtMostOncePerSecondAndNeverBelowMinimum() {
        val controller = AdaptiveBitrateController(preset)
        val first = preset.initialBitrateBps * 80 / 100
        assertEquals(first, controller.update(0, true, true))
        assertNull(controller.update(999, true, true))
        assertEquals(first * 80 / 100, controller.update(1000, true, true))
        for (second in 2L..100L) {
            controller.update(second * 1000, true, true)
            assertTrue(controller.currentBitrateBps in preset.minBitrateBps..preset.maxBitrateBps)
        }
        assertEquals(preset.minBitrateBps, controller.currentBitrateBps)
        assertNull(controller.update(101000, true, true))
    }

    @Test fun recoveryNeedsFiveHealthySecondsThenIncreasesAtMostEveryThreeSeconds() {
        val controller = AdaptiveBitrateController(preset)
        controller.update(0, true, true)
        val reduced = controller.currentBitrateBps
        assertNull(controller.update(1000, false, true))
        assertNull(controller.update(5999, false, true))
        val recovered = (reduced.toLong() * 110 / 100).toInt()
        assertEquals(recovered, controller.update(6000, false, true))
        assertNull(controller.update(8999, false, true))
        assertEquals((recovered.toLong() * 110 / 100).toInt(), controller.update(9000, false, true))
        for (second in 12L..120L step 3) controller.update(second * 1000, false, true)
        assertEquals(preset.maxBitrateBps, controller.currentBitrateBps)
        assertNull(controller.update(123000, false, true))
    }

    @Test fun renewedCongestionAndNoViewersEachRestartTheHealthyInterval() {
        val controller = AdaptiveBitrateController(preset)
        controller.update(0, true, true)
        assertNull(controller.update(1000, false, true))
        controller.update(4000, true, true)
        assertNull(controller.update(5000, false, true))
        assertNull(controller.update(9000, false, true))
        assertNull(controller.update(10000, false, false))
        assertNull(controller.update(20000, false, false))
        assertNull(controller.update(21000, false, true))
        assertNull(controller.update(25999, false, true))
        assertTrue(controller.update(26000, false, true) != null)
    }

    @Test fun rejectedEncoderUpdateKeepsCooldownAndUsesActualBitrate() {
        val controller = AdaptiveBitrateController(preset)
        controller.update(0, true, true)
        controller.resetTo(preset.initialBitrateBps)
        assertEquals(preset.initialBitrateBps, controller.currentBitrateBps)
        assertNull(controller.update(1, true, true))
        assertEquals(preset.initialBitrateBps * 80 / 100, controller.update(1000, true, true))
        controller.resetTo(1)
        assertEquals(preset.minBitrateBps, controller.currentBitrateBps)
        controller.resetTo(Int.MAX_VALUE)
        assertEquals(preset.maxBitrateBps, controller.currentBitrateBps)
    }
}
