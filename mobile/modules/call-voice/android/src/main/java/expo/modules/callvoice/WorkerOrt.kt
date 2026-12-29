package expo.modules.callvoice

import android.os.Bundle
import android.os.IBinder
import android.os.Parcel
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * 앱 쪽: 통화 팝업이 Shizuku와 연결되어 있으면 목소리 계산을 그쪽 프로세스로 보냅니다.
 * 처음에는 모델 파일을 넘기고 열고, 새 입력 모양마다 한 번 미리 돌려 보는 동안 앱 안에서 계산합니다 (끊김 없이).
 * 그쪽이 실패하면 이번 연결 동안은 앱 안에서만 계산합니다.
 */
internal object WorkerOrt {
  @Volatile private var remote: IBinder? = null
  private val prep = Executors.newSingleThreadExecutor()
  private val warm = Executors.newSingleThreadExecutor()
  private val keys = ConcurrentHashMap<String, String>() // 앱의 모델 경로 -> 그쪽에서 열린 이름
  private val pending = ConcurrentHashMap.newKeySet<String>()
  private val shapes = ConcurrentHashMap.newKeySet<String>()
  @Volatile private var broken: String? = null
  @Volatile var where = "app"; private set
  @Volatile var workerCpus = "?"; private set
  @Volatile var state = "off"; private set

  /** 기록에 붙일 한 줄 */
  fun summary(): String = "ort=$where wcpus=$workerCpus wstate=$state"

  private fun call(code: Int, b: Bundle): Bundle {
    val r = remote ?: error("연결 없음")
    val data = Parcel.obtain(); val reply = Parcel.obtain()
    try {
      data.writeBundle(b)
      check(r.transact(code, data, reply, 0))
      val out = reply.readBundle(WorkerOrt::class.java.classLoader) ?: error("답 없음")
      out.getString("error")?.let { error(it) }
      out.getString("cpus")?.let { workerCpus = it }
      return out
    } finally { data.recycle(); reply.recycle() }
  }

  private fun fail(e: Throwable) { broken = e.toString().take(80); state = "err:${broken}"; where = "app" }

  fun attach(binder: IBinder) {
    remote = binder; broken = null; keys.clear(); pending.clear(); shapes.clear(); state = "on"
    runCatching {
      Class.forName("expo.modules.ortlite.RemoteOrt").getField("runner")
        .set(null, java.util.function.Function<Bundle, Bundle?> { run(it) })
    }.onFailure { fail(it) }
  }

  fun detach() {
    remote = null; where = "app"; state = "off"
    runCatching { Class.forName("expo.modules.ortlite.RemoteOrt").getField("runner").set(null, null) }
  }

  /** 모델 파일을 그쪽으로 넘기고 엽니다 (처음 한 번은 몇 초 걸림, 그동안은 앱 안에서 계산) */
  private fun prepare(path: String, threads: Int, fast: Boolean) {
    val f = File(path)
    val base = f.name.replace(Regex("[^A-Za-z0-9._]"), "_")
    val key = "$base-${f.length()}-${f.lastModified()}"
    if (!call(ORT_HAS, Bundle().apply { putString("key", key) }).getBoolean("has")) {
      state = "copy:$base"
      RandomAccessFile(f, "r").use { inp ->
        val buf = ByteArray(256 * 1024)
        var off = 0L
        while (true) {
          val n = inp.read(buf)
          val last = n <= 0 || off + n >= f.length()
          val chunk = if (n <= 0) ByteArray(0) else if (n == buf.size) buf else buf.copyOf(n)
          call(ORT_PUT, Bundle().apply { putString("key", key); putString("base", base); putLong("off", off); putByteArray("bytes", chunk); putBoolean("last", last) })
          if (n > 0) off += n
          if (last) break
        }
      }
    }
    state = "open:$base"
    call(ORT_OPEN, Bundle().apply { putString("key", key); putInt("threads", threads); putBoolean("fast", fast) })
    keys[path] = key
    state = "ready"
  }

  private fun run(req: Bundle): Bundle? {
    if (remote == null || broken != null) { where = "app"; return null }
    val path = req.getString("path") ?: return null
    // 한 번에 넘길 수 있는 크기에 한계가 있어서, 긴 파일 변환 같은 큰 계산은 앱 안에서 (통화 조각은 0.5MB 아래)
    val names = req.getStringArray("names").orEmpty()
    if (names.sumOf { req.getByteArray("b:$it")?.size ?: 0 } > 600_000) { where = "app"; return null }
    val key = keys[path]
    if (key == null) {
      if (pending.add(path)) prep.execute {
        runCatching { prepare(path, req.getInt("threads", 6), req.getBoolean("fast")) }.onFailure { fail(it) }
      }
      where = "app"; return null
    }
    req.putString("key", key)
    // 처음 보는 입력 모양은 그쪽에서 한 번 미리 돌려 둡니다 (빠른 계산은 새 모양 첫 계산이 느림). 이번엔 앱에서 계산
    val shape = key + names.joinToString { n -> n + req.getLongArray("d:$n").contentToString() }
    if (!shapes.contains(shape)) {
      if (pending.add(shape)) warm.execute {
        runCatching { call(ORT_RUN, req); shapes.add(shape) }.onFailure { fail(it) }
      }
      where = "app"; return null
    }
    return runCatching { call(ORT_RUN, req) }.onFailure { fail(it) }.getOrNull()?.also { where = "worker" }
  }
}
