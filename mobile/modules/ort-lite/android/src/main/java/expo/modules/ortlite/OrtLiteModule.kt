package expo.modules.ortlite

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.TypedArray
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * ONNX 모델을 폰 안에서 돌리는 작은 모듈.
 *  1) open(path)            -> 세션 번호 (백그라운드에서 모델 읽기)
 *  2) setInput(...)         -> 입력을 네이티브 메모리로 복사 (JS 스레드, 빠름)
 *  3) run(id)               -> 계산 (백그라운드), 출력 이름 목록
 *  4) outputDims / outputData -> 결과 꺼내기 (float32는 바이트로, JS에서 Float32Array로 봄)
 */
class OrtLiteModule : Module() {
  private val env: OrtEnvironment by lazy { OrtEnvironment.getEnvironment() }
  private val sessions = ConcurrentHashMap<Int, OrtSession>()
  private val inputs = ConcurrentHashMap<Int, MutableMap<String, OnnxTensor>>()
  private val outputs = ConcurrentHashMap<Int, OrtSession.Result>()
  private val nextId = AtomicInteger(1)

  private fun session(id: Int) = sessions[id] ?: throw CodedException("ERR_NO_SESSION", "모델이 열려 있지 않습니다 ($id)", null)

  private fun clearInputs(id: Int) {
    inputs.remove(id)?.values?.forEach { it.close() }
  }

  private fun clearOutputs(id: Int) {
    outputs.remove(id)?.close()
  }

  override fun definition() = ModuleDefinition {
    Name("OrtLite")

    AsyncFunction("open") { path: String, threads: Int ->
      val opts = OrtSession.SessionOptions()
      opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
      if (threads > 0) opts.setIntraOpNumThreads(threads)
      val s = env.createSession(path.removePrefix("file://"), opts)
      val id = nextId.getAndIncrement()
      sessions[id] = s
      id
    }

    Function("fileSize") { path: String -> java.io.File(path.removePrefix("file://")).length().toDouble() }

    Function("inputNames") { id: Int -> session(id).inputNames.toList() }

    Function("setInput") { id: Int, name: String, type: String, dims: List<Long>, data: TypedArray ->
      val shape = dims.toLongArray()
      val src = data.toDirectBuffer().order(ByteOrder.nativeOrder())
      val copy = ByteBuffer.allocateDirect(src.remaining()).order(ByteOrder.nativeOrder())
      copy.put(src.duplicate()); copy.rewind()
      val tensor = when (type) {
        "float32" -> OnnxTensor.createTensor(env, copy.asFloatBuffer(), shape)
        "int64" -> OnnxTensor.createTensor(env, copy.asLongBuffer(), shape)
        else -> throw CodedException("ERR_TYPE", "지원하지 않는 입력 형식: $type", null)
      }
      val map = inputs.getOrPut(id) { mutableMapOf() }
      map.remove(name)?.close()
      map[name] = tensor
    }

    AsyncFunction("run") { id: Int ->
      val s = session(id)
      clearOutputs(id)
      val feeds = inputs[id] ?: throw CodedException("ERR_NO_INPUT", "입력이 없습니다", null)
      val result = s.run(feeds)
      clearInputs(id)
      outputs[id] = result
      result.map { it.key }
    }

    Function("outputDims") { id: Int, name: String ->
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      t.info.shape.map { it.toDouble() }
    }

    Function("outputData") { id: Int, name: String ->
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      // 결과는 모두 float32 입니다. 네이티브 메모리를 바이트로 그대로 복사합니다 (안드로이드는 리틀 엔디언).
      val src = t.byteBuffer ?: throw CodedException("ERR_OUTPUT", "출력을 읽지 못했습니다: $name", null)
      val out = ByteArray(src.remaining())
      src.get(out)
      out
    }

    Function("close") { id: Int ->
      clearInputs(id)
      clearOutputs(id)
      sessions.remove(id)?.close()
    }
  }
}
