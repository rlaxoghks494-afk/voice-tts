package expo.modules.callvoice

import ai.onnxruntime.OnnxJavaType
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.os.Bundle
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap

internal const val ORT_HAS = 20
internal const val ORT_PUT = 21
internal const val ORT_OPEN = 22
internal const val ORT_RUN = 23

/**
 * Shizuku 쪽(셸) 프로세스에서 목소리 계산을 돌립니다.
 * 이 프로세스는 안드로이드가 앱처럼 관리하지 않아서, 통화 중에도 빠른 코어를 뺏기지 않을 것으로 봄 (폰 기록으로 확인).
 * 앱 폴더는 셸이 못 읽어서, 모델 파일은 처음 한 번 /data/local/tmp 로 받아 둡니다.
 */
internal object ShellOrt {
  private val dir = File("/data/local/tmp/voice-tts-models")
  private val env by lazy { OrtEnvironment.getEnvironment() }
  private val sessions = ConcurrentHashMap<String, OrtSession>()

  private fun cpus(): String = runCatching {
    File("/proc/self/status").readLines().first { it.startsWith("Cpus_allowed_list") }.substringAfter(':').trim()
  }.getOrDefault("?")

  fun handle(code: Int, b: Bundle): Bundle = when (code) {
    ORT_HAS -> Bundle().apply { putBoolean("has", File(dir, b.getString("key")!!).exists()); putString("cpus", cpus()) }
    ORT_PUT -> {
      val key = b.getString("key")!!
      dir.mkdirs()
      val part = File(dir, "$key.part")
      val off = b.getLong("off")
      if (off == 0L) part.delete()
      RandomAccessFile(part, "rw").use { it.seek(off); it.write(b.getByteArray("bytes")!!) }
      if (b.getBoolean("last")) {
        // 같은 모델의 예전 사본은 지움 (자리 차지 않게)
        val base = b.getString("base")!!
        dir.listFiles().orEmpty().filter { it.name.startsWith("$base-") && it.name != key && it.name != part.name }.forEach { it.delete() }
        check(part.renameTo(File(dir, key)))
      }
      Bundle()
    }
    ORT_OPEN -> {
      val key = b.getString("key")!!
      sessions.getOrPut(key) {
        val threads = b.getInt("threads", 6)
        val opts = OrtSession.SessionOptions()
        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
        if (b.getBoolean("fast")) {
          opts.addXnnpack(mapOf("intra_op_num_threads" to threads.toString()))
          opts.setIntraOpNumThreads(1)
        } else opts.setIntraOpNumThreads(threads)
        env.createSession(File(dir, key).path, opts)
      }
      Bundle().apply { putString("cpus", cpus()) }
    }
    ORT_RUN -> {
      val s = sessions[b.getString("key")!!] ?: error("모델이 열려 있지 않음")
      val feeds = HashMap<String, OnnxTensor>()
      try {
        for (n in b.getStringArray("names")!!) {
          val bytes = b.getByteArray("b:$n")!!
          val buf = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder()).put(bytes).also { it.rewind() }
          val dims = b.getLongArray("d:$n")!!
          feeds[n] = when (b.getString("t:$n")) {
            "float32" -> OnnxTensor.createTensor(env, buf.asFloatBuffer(), dims)
            "int64" -> OnnxTensor.createTensor(env, buf.asLongBuffer(), dims)
            else -> error("입력 형식")
          }
        }
        s.run(feeds).use { result ->
          val out = Bundle()
          val names = ArrayList<String>()
          for ((n, v) in result) {
            val t = v as OnnxTensor
            val src = t.byteBuffer ?: error("출력")
            val bytes = ByteArray(src.remaining()); src.get(bytes)
            out.putString("t:$n", when (t.info.type) {
              OnnxJavaType.FLOAT -> "float32"; OnnxJavaType.DOUBLE -> "float64"
              OnnxJavaType.INT64 -> "int64"; OnnxJavaType.INT32 -> "int32"; else -> t.info.type.toString()
            })
            out.putLongArray("d:$n", t.info.shape)
            out.putByteArray("b:$n", bytes)
            names.add(n)
          }
          out.putStringArray("names", names.toTypedArray())
          out.putString("cpus", cpus())
          out
        }
      } finally { feeds.values.forEach { it.close() } }
    }
    else -> error("알 수 없는 요청")
  }

  fun close() { sessions.values.forEach { runCatching { it.close() } }; sessions.clear() }
}
