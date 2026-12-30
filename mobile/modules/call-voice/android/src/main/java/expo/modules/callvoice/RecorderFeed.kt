package expo.modules.callvoice

/** 삼성 음성 녹음 단독 사용 시의 PCM16 출력. 앱이 읽었다는 보장은 없고 트랙이 받은 양만 센다. */
internal class RecorderFeed(private val rate: Int, channels: Int) {
  private val frameBytes = 2 * channels
  private val burstFrames = rate / 50L
  private var nextFrame = 0L
  private var start = -1L
  private var lastWrite = -1L
  @Volatile private var inputSeen = false
  @Volatile private var outputSeen = false
  @Volatile private var stalled = false
  private var lastLabel = ""

  // 가상 장치가 빨리 받아도 20ms보다 앞서지 않는다. 정지 뒤 누적된 시간만큼 몰아 쓰지 않는다.
  fun limit(nowMs: Long, available: Int): Int {
    if (start < 0) { start = nowMs; lastWrite = nowMs }
    val elapsedFrames = (nowMs - start) * rate / 1000
    nextFrame = maxOf(nextFrame, elapsedFrames)
    val frames = (elapsedFrames + burstFrames - nextFrame).coerceIn(0, burstFrames)
    return minOf(available / frameBytes, frames.toInt()) * frameBytes
  }

  fun input(pcm: ByteArray) {
    if (!inputSeen && pcm.any { it != 0.toByte() }) inputSeen = true
  }

  fun written(nowMs: Long, pcm: ByteArray?, offset: Int, bytes: Int) {
    if (bytes == 0) {
      if (nowMs - lastWrite >= 2000) stalled = true
      return
    }
    lastWrite = nowMs
    stalled = false
    nextFrame += bytes / frameBytes
    if (!outputSeen && pcm != null) {
      for (i in offset until offset + bytes) if (pcm[i] != 0.toByte()) {
        outputSeen = true
        break
      }
    }
  }

  fun info() = " recIn=${if (inputSeen) 1 else 0} recOut=${if (outputSeen) 1 else 0} stalled=${if (stalled) 1 else 0}"

  /** 상태가 바뀔 때만 기존 팝업을 갱신한다. 녹음 파일에 저장됐다는 의미가 아니다. */
  fun changedLabel(silenced: Boolean): String? {
    val label = when {
      silenced -> "안드로이드가 녹음 앱 입력을 무음 처리 중"
      stalled -> "가상 마이크 출력 대기 중"
      outputSeen -> "가상 마이크에 변환 신호 전달됨"
      inputSeen -> "변환 음성 출력 대기 중"
      else -> "녹음용 마이크 입력 대기 중"
    }
    if (label == lastLabel) return null
    lastLabel = label
    return label
  }
}
