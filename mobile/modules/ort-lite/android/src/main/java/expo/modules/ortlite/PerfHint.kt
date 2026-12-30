package expo.modules.ortlite

import android.content.Context
import android.os.Build
import android.os.PerformanceHintManager
import android.os.Process
import java.io.File

/**
 * 안드로이드 성능 힌트 (PerformanceHintManager, 안드로이드 12부터).
 * 조각마다 '언제까지 끝내야 하는지'와 '실제로 걸린 시간'을 폰에 알려, 바쁠 때 CPU 속도를 올리고 여유 있으면 낮추게 합니다.
 * 소리 계산은 건드리지 않습니다. 폰이 지원하지 않거나 오류가 나면 아무것도 하지 않습니다.
 */
internal object PerfHint {
  private val workers = HashMap<Int, Set<Int>>() // 모델 번호 -> 그 모델의 계산 스레드
  private var runner = 0                          // 모델 계산을 부르는 스레드 (계산도 같이 함)
  private var session: PerformanceHintManager.Session? = null
  private var used: Set<Int> = emptySet()
  private var target = 0L
  private var status = "none"

  private fun tasks() = File("/proc/self/task").list().orEmpty().mapNotNull { it.toIntOrNull() }.toSet()
  private fun comm(tid: Int) = runCatching { File("/proc/self/task/$tid/comm").readText().trim() }.getOrNull()

  /** 모델을 여는 동안 새로 생긴 스레드를 기억. ONNX Runtime 스레드는 만든 스레드의 이름을 물려받아 그것으로 가려냄 */
  fun <T> opening(open: () -> T): Pair<T, Set<Int>> {
    val before = runCatching { tasks() }.getOrDefault(emptySet())
    val out = open()
    val mine = runCatching {
      val name = comm(Process.myTid())
      if (name == null || before.isEmpty()) emptySet() else (tasks() - before).filter { comm(it) == name }.toSet()
    }.getOrDefault(emptySet())
    return out to mine
  }

  @Synchronized fun add(id: Int, tids: Set<Int>) { workers[id] = tids }
  @Synchronized fun remove(id: Int) { workers.remove(id) }
  @Synchronized fun running() { runner = Process.myTid() }

  /** 조각 하나가 끝날 때마다 부름. 돌려주는 값은 앱 기록용: on=스레드 수, none=지원 안 함, err=오류 */
  @Synchronized fun report(ctx: Context?, blockMs: Int, actualMs: Int): String {
    if (Build.VERSION.SDK_INT < 31 || ctx == null || blockMs <= 0 || actualMs <= 0) return status
    try {
      // 조각 길이의 2/3 안에 끝내는 것을 목표로 (밀리지 않게 여유를 둠)
      val goal = blockMs * 1_000_000L * 2 / 3
      val want = workers.values.flatten().toSet() + setOf(runner, Process.myTid()).filter { it > 0 }
      if (want != used) {
        session?.close(); session = null
        used = want; target = goal
        val live = tasks()
        val tids = want.filter { it in live }.toIntArray()
        session = ctx.getSystemService(PerformanceHintManager::class.java)?.createHintSession(tids, goal)
        status = if (session != null) "on${tids.size}" else "none"
      }
      val s = session ?: return status
      if (goal != target) { s.updateTargetWorkDuration(goal); target = goal }
      s.reportActualWorkDuration(actualMs * 1_000_000L)
    } catch (e: Throwable) {
      runCatching { session?.close() }; session = null
      status = "err:${e.javaClass.simpleName}"
    }
    return status
  }
}
