package expo.modules.callvoice

import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import java.io.File

/** 통화가 느려지는 원인을 가르기 위한 기록용 값. 읽지 못하는 값은 '?'로 남김 (안드로이드가 막을 수 있음) */
internal object PerfInfo {
  private var last = HashMap<String, Long>()
  private var readAt = 0L
  private fun read(path: String): String? = runCatching { File(path).readText().trim() }.getOrNull()

  /** 온도·코어 상태는 읽는 데 몇 ms가 들어 5초에 한 번만 읽고, 그 사이 줄에는 창 상태(win)만 남깁니다 (12-30 하린님) */
  fun read(ctx: Context): String {
    val now = SystemClock.elapsedRealtime()
    if (readAt != 0L && now - readAt < 5000) return "win=${Keeper.mode}"
    readAt = now
    return "${system(ctx)} win=${Keeper.mode}"
  }

  private fun system(ctx: Context): String {
    val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
    val thermal = runCatching { pm.currentThermalStatus.toString() }.getOrDefault("?")
    val headroom = if (Build.VERSION.SDK_INT >= 30)
      runCatching { "%.2f".format(pm.getThermalHeadroom(0)) }.getOrDefault("?") else "?"
    val status = read("/proc/self/status")?.lines().orEmpty()
    fun of(key: String) = status.firstOrNull { it.startsWith("$key:") }?.substringAfter(':')?.trim()
    val allowed = of("Cpus_allowed_list") ?: "?"
    // 앱이 쥐고 있는 메모리(압축해 둔 것 포함, MB)
    val mem = listOf("RssAnon", "VmSwap").sumOf { of(it)?.substringBefore(' ')?.toLongOrNull() ?: 0 } / 1024
    // 지난 기록 뒤로 일을 한 스레드들이 마지막으로 돈 코어 번호 (stat 39번째 값 = 이름 괄호 뒤 37번째)
    val running = runCatching {
      val now = HashMap<String, Long>()
      val cores = File("/proc/self/task").listFiles().orEmpty().mapNotNull { t ->
        val f = (read("${t.path}/stat") ?: return@mapNotNull null).substringAfterLast(')').trim().split(' ')
        val used = (f.getOrNull(11)?.toLongOrNull() ?: 0) + (f.getOrNull(12)?.toLongOrNull() ?: 0)
        now[t.name] = used
        if (used - (last[t.name] ?: used) >= 2) f.getOrNull(36) else null
      }
      last = now
      cores.groupingBy { it }.eachCount().toSortedMap(compareBy { it.toIntOrNull() ?: 99 })
        .entries.joinToString(",") { "${it.key}x${it.value}" }
    }.getOrDefault("?")
    val freq = (0 until Runtime.getRuntime().availableProcessors()).joinToString("/") { c ->
      read("/sys/devices/system/cpu/cpu$c/cpufreq/scaling_cur_freq")?.toLongOrNull()?.let { (it / 1000).toString() } ?: "?"
    }
    return "mem=$mem th=$thermal hr=$headroom cpus=$allowed run=$running mhz=$freq"
  }
}
