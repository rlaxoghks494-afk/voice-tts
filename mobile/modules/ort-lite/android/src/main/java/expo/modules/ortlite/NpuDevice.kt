package expo.modules.ortlite

import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.system.Os
import java.io.File

/**
 * 스냅드래곤 NPU (퀄컴 QNN 플러그인). CPU 계산 라이브러리(onnxruntime-android)는 그대로 두고 따로 붙입니다.
 * NPU를 처음 고를 때만 불러오므로, 고르지 않으면 앱의 동작은 예전과 같습니다.
 */
internal class NpuDevice(private val env: OrtEnvironment, context: Context) {
  private val libs = context.applicationInfo.nativeLibraryDir
  private var ready = false

  @Synchronized fun addTo(o: OrtSession.SessionOptions) {
    if (!ready) {
      check(File(libs, "libQnnHtp.so").exists()) { "앱에 NPU 라이브러리가 없어요" }
      // NPU 안에서 도는 라이브러리(Skel)를 찾을 곳
      Os.setenv("ADSP_LIBRARY_PATH", "$libs;/vendor/dsp/cdsp;/vendor/lib/rfsa/adsp", true)
      env.registerExecutionProviderLibrary(EP, File(libs, "libonnxruntime_providers_qnn.so").path)
      ready = true
    }
    val device = env.epDevices.filter { it.epName == EP }
    check(device.isNotEmpty()) { "이 폰에서 NPU를 찾지 못했어요" }
    o.addExecutionProvider(listOf(device.firstOrNull { it.device.type.name == "NPU" } ?: device.first()), mapOf(
      "backend_path" to File(libs, "libQnnHtp.so").path,
      "htp_performance_mode" to "sustained_high_performance",
      "htp_graph_finalization_optimization_mode" to "1",
    ))
  }

  private companion object { const val EP = "QNNExecutionProvider" }
}
