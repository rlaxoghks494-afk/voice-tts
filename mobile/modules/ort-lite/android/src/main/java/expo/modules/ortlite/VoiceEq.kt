package expo.modules.ortlite

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin

/** 음색 맞추기(src/voice/timbre.ts의 EqMatcher)에서 무거운 두 계산. 자바스크립트와 같은 식·같은 순서라 소리는 같습니다.
 *  폰의 자바스크립트로는 0.75초 조각마다 0.1~0.2초가 걸렸습니다. 고칠 때는 timbre.ts와 같이 고치세요. */
internal object VoiceEq {
  /** timbre.ts bandPower: 말소리 프레임만 모은 띠별 평균 세기를 out에 쓰고 프레임 수를 돌려줍니다 */
  fun bands(x: FloatArray, sr: Int, nfft: Int, edges: DoubleArray, out: DoubleArray): Int {
    val nb = edges.size - 1
    out.fill(0.0)
    val win = DoubleArray(nfft) { 0.5 - 0.5 * cos((2 * PI * it) / nfft) }
    // 주파수 칸마다 어느 띠인지 (-1: 범위 밖)
    val cnt = DoubleArray(nb)
    val band = IntArray(nfft / 2) { k ->
      val f = k.toDouble() * sr / nfft
      if (k == 0 || f < edges[0] || f >= edges[nb]) -1
      else {
        var b = 0
        while (f >= edges[b + 1]) b++
        cnt[b]++
        b
      }
    }
    val re = DoubleArray(nfft)
    val im = DoubleArray(nfft)
    val energy = ArrayList<Double>()
    val power = ArrayList<DoubleArray>()
    var s = 0
    while (s + nfft <= x.size) {
      var e = 0.0
      for (i in 0 until nfft) {
        val v = x[s + i].toDouble()
        e += v * v
        re[i] = v * win[i]
        im[i] = 0.0
      }
      fft(re, im)
      val p = DoubleArray(nb)
      for (k in 1 until nfft / 2) {
        val b = band[k]
        if (b >= 0) p[b] += re[k] * re[k] + im[k] * im[k]
      }
      for (b in 0 until nb) p[b] = if (cnt[b] > 0) p[b] / cnt[b] else 0.0
      energy.add(e)
      power.add(p)
      s += nfft / 2
    }
    var emax = 0.0
    for (e in energy) emax = max(emax, e)
    var n = 0
    for (i in energy.indices) {
      if (energy[i] < emax * 0.01) continue
      for (b in 0 until nb) out[b] += power[i][b]
      n++
    }
    if (n > 0) for (b in 0 until nb) out[b] /= n.toDouble()
    return n
  }

  /** timbre.ts EqMatcher.process: x는 앞 조각의 끝(taps-1개) + 이번 조각 */
  fun filter(taps: FloatArray, x: FloatArray): FloatArray {
    val m = taps.size
    val h = DoubleArray(m) { taps[it].toDouble() }
    return FloatArray(max(0, x.size - (m - 1))) { n ->
      var s = 0.0
      for (k in 0 until m) s += h[k] * x[n + m - 1 - k]
      s.toFloat()
    }
  }

  private fun fft(re: DoubleArray, im: DoubleArray) {
    val n = re.size
    var j = 0
    for (i in 1 until n) {
      var bit = n shr 1
      while (j and bit != 0) { j = j xor bit; bit = bit shr 1 }
      j = j xor bit
      if (i < j) {
        val a = re[i]; re[i] = re[j]; re[j] = a
        val b = im[i]; im[i] = im[j]; im[j] = b
      }
    }
    var len = 2
    while (len <= n) {
      val ang = (-2 * PI) / len
      val wr = cos(ang)
      val wi = sin(ang)
      val half = len / 2
      var i = 0
      while (i < n) {
        var cr = 1.0
        var ci = 0.0
        for (k in 0 until half) {
          val p = i + k
          val q = p + half
          val ar = re[q] * cr - im[q] * ci
          val ai = re[q] * ci + im[q] * cr
          re[q] = re[p] - ar; im[q] = im[p] - ai
          re[p] += ar; im[p] += ai
          val t = cr * wr - ci * wi
          ci = cr * wi + ci * wr
          cr = t
        }
        i += len
      }
      len = len shl 1
    }
  }
}
