package expo.modules.callvoice

fun main() {
  for (channels in 1..2) {
    val frame = 2 * channels
    val feed = RecorderFeed(48000, channels)
    val zeros = ByteArray(480 * frame)
    check(feed.changedLabel(false)!!.contains("입력 대기"))
    feed.input(zeros)
    check(feed.changedLabel(false) == null)
    feed.input(byteArrayOf(1, 0))
    check(feed.changedLabel(false)!!.contains("출력 대기"))
    check(feed.limit(0, zeros.size) == zeros.size)
    feed.written(0, null, 0, zeros.size)
    feed.written(0, zeros, 0, zeros.size)
    check(feed.limit(0, zeros.size) == 0)
    check(feed.changedLabel(false) == null)
    val pcm = zeros.copyOf().apply { this[frame] = 1 }
    check(feed.limit(1, zeros.size) == 48 * frame)
    feed.written(1, pcm, 0, frame)
    check(feed.info().contains("recOut=0"))
    feed.written(1, pcm, frame, frame)
    check(feed.changedLabel(false)!!.contains("신호 전달"))
    check(feed.changedLabel(true)!!.contains("무음"))
    check(feed.changedLabel(true) == null)
    feed.written(2001, pcm, 0, 0)
    check(feed.changedLabel(false)!!.contains("출력 대기"))
    check(feed.limit(2001, 48000 * frame) == 960 * frame)
    feed.written(2001, pcm, 0, zeros.size)
    check(feed.changedLabel(false)!!.contains("신호 전달"))
    val clock = RecorderFeed(48000, channels)
    var total = 0
    for (t in 0L..10000L) {
      repeat(4) {
        val n = clock.limit(t, zeros.size)
        if (n > 0) {
          check(n % frame == 0)
          clock.written(t, zeros, 0, n)
          total += n / frame
        }
      }
      check(total.toLong() == t * 48 + 960)
    }
  }
  println("모노·스테레오 출력 속도, 부분 쓰기, 무음, 정지와 복귀 검사 통과")
}
