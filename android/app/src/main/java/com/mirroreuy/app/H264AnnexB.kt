package com.mirroreuy.app

data class H264AccessUnit(val nals: List<ByteArray>) {
    val hasPicture: Boolean get() = nals.any { (it[0].toInt() and 31) in 1..5 }
    val keyframe: Boolean get() = nals.any { (it[0].toInt() and 31) == 5 }
}

/** Small bounded Annex-B helper; codec output is copied before MediaCodec releases it. */
class H264ParameterCache(private val maxFrameBytes: Int = 2 * 1024 * 1024 - 16) {
    private var sps: ByteArray? = null
    private var pps: ByteArray? = null

    fun clear() { sps = null; pps = null }

    fun inspect(bytes: ByteArray, allowRawParameter: Boolean = false): H264AccessUnit {
        require(bytes.isNotEmpty() && bytes.size <= maxFrameBytes) { "Ukuran frame H.264 tidak didukung; turunkan resolusi" }
        val starts = ArrayList<Pair<Int, Int>>()
        var index = 0
        while (index + 2 < bytes.size) {
            val prefix = if (bytes[index] == 0.toByte() && bytes[index + 1] == 0.toByte()) {
                when {
                    bytes[index + 2] == 1.toByte() -> 3
                    index + 3 < bytes.size && bytes[index + 2] == 0.toByte() && bytes[index + 3] == 1.toByte() -> 4
                    else -> 0
                }
            } else 0
            if (prefix > 0) {
                require(starts.size < 1024) { "Terlalu banyak unit H.264 dalam satu frame" }
                starts.add(index to index + prefix)
                index += prefix
            } else index++
        }
        val nals = if (starts.isEmpty() && allowRawParameter && (bytes[0].toInt() and 31) in 7..8) {
            listOf(bytes.copyOf())
        } else {
            require(starts.isNotEmpty()) { "Encoder tidak menghasilkan H.264 Annex-B yang kompatibel" }
            starts.mapIndexed { position, start ->
                val end = starts.getOrNull(position + 1)?.first ?: bytes.size
                require(end > start.second) { "Unit H.264 kosong" }
                bytes.copyOfRange(start.second, end)
            }
        }
        for (nal in nals) {
            val type = nal[0].toInt() and 31
            require((nal[0].toInt() and 0x80) == 0 && type in 1..23) { "Unit H.264 tidak valid" }
            if (type == 7) {
                require(nal.size in 4..65536 && (nal[1].toInt() and 0xff) == 66) {
                    "Encoder tidak mendukung H.264 Baseline untuk Mirror Euy; coba 720p / 30 FPS"
                }
                sps = nal.copyOf()
            } else if (type == 8) {
                require(nal.size in 2..65536) { "PPS H.264 tidak valid" }
                pps = nal.copyOf()
            }
        }
        return H264AccessUnit(nals)
    }

    /** Returns the legacy 0x03 media packet, with a self-contained IDR for recovery. */
    fun videoPacket(unit: H264AccessUnit): ByteArray? {
        if (!unit.hasPicture) return null
        val nals = unit.nals.toMutableList()
        if (unit.keyframe) {
            val currentSps = sps ?: return null
            val currentPps = pps ?: return null
            val parameterStart = if ((nals[0][0].toInt() and 31) == 9) 1 else 0
            if (nals.none { (it[0].toInt() and 31) == 7 }) nals.add(parameterStart, currentSps)
            if (nals.none { (it[0].toInt() and 31) == 8 }) {
                var position = parameterStart
                while (position < nals.size && (nals[position][0].toInt() and 31) in listOf(7, 13)) position++
                nals.add(position, currentPps)
            }
        }
        val size = 1L + nals.sumOf { 4L + it.size }
        require(size <= maxFrameBytes) { "Frame H.264 terlalu besar; turunkan resolusi" }
        val packet = ByteArray(size.toInt())
        packet[0] = 0x03
        var position = 1
        for (nal in nals) {
            packet[position + 3] = 1
            position += 4
            nal.copyInto(packet, position)
            position += nal.size
        }
        return packet
    }
}
