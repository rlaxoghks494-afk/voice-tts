package expo.modules.callvoice

import android.content.Context
import android.os.Build
import android.os.PowerManager
import java.io.File

/** 통화가 느려지는 원인을 가르기 위한 기록용 값. 읽지 못하는 값은 '?'로 남김 (안드로이드가 막을 수 있음) */
internal object PerfInfo {
  private var last = HashMap<String, Long>()
  private fun read(path: String): String? = runCatching { File(path).readText().trim() }.getOrNull()

  fun read(ctx: Context): String {
    val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
    val thermal = runCatching { pm.currentThermalStatus.toString() }.getOrDefault("?")
    val headroom = if (Build.VERSION.SDK_INT >= 30)
      runCatching { "%.2f".format(pm.getThermalHeadroom(0)) }.getOrDefault("?") else "?"
    val allowed = read("/proc/self/status")?.lineSequence()
      ?.firstOrNull { it.startsWith("Cpus_allowed_list") }?.substringAfter(':')?.trim() ?: "?"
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
    return "th=$thermal hr=$headroom cpus=$allowed run=$running mhz=$freq ${WorkerOrt.summary()}"
  }
}
