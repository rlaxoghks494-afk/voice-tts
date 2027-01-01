package expo.modules.callvoice

import android.content.Intent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.typedarray.TypedArray

class CallVoiceModule : Module() {
  private var photoPromise: expo.modules.kotlin.Promise? = null
  private val PHOTO_REQ = 7311

  private val ctx get() = checkNotNull(appContext.reactContext).applicationContext
  private val emit: (String,Map<String,Any>) -> Unit = { event,data -> sendEvent(event,data) }

  override fun definition() = ModuleDefinition {
    Name("CallVoice")
    Events("callInput","callReset","callStatus","appClosed")
    OnCreate { CallBus.send = emit }
    OnDestroy {
      if (CallBus.send === emit) {
        CallBus.send = null
        CallBus.current?.stopSelf()
      }
    }
    // 앱을 종료했을 때(최근 앱에서 밀어 닫기 등)만 알림. 글자 크기를 바꿔 화면을 새로 만드는 것 등은 종료가 아님 (01-01 유인나님)
    OnActivityDestroys { if (appContext.currentActivity?.isFinishing == true) sendEvent("appClosed",emptyMap<String,Any>()) }
    AsyncFunction("apps") { CallOptions.apps(ctx) }
    Function("selected") { CallOptions.selected(ctx) }
    Function("save") { list: List<String> -> CallOptions.save(ctx,list) }
    Function("state") { mapOf("active" to (CallBus.current != null),"text" to CallBus.status,"inCall" to CallBus.inCall) }
    Function("problem") { CallOptions.problem(ctx) }
    AsyncFunction("overlay") { CallOptions.overlay(ctx) }.runOnQueue(Queues.MAIN)
    AsyncFunction("start") { btMic: Boolean, monitor: Boolean ->
      check(appContext.currentActivity != null)
      CallOptions.start(ctx,btMic,monitor)
    }.runOnQueue(Queues.MAIN)
    // 지난번에 앱이 비정상으로 꺼졌으면 그 원인을 알려 줍니다 (안드로이드가 기록한 종료 이유)
    // 통화 팝업만 그리는 따로 도는 부분(:popup)이 정리된 것은 앱이 꺼진 것이 아니므로 뺌 (01-01 유인나님)
    Function("lastExit") {
      val am = ctx.getSystemService(android.app.ActivityManager::class.java)
      val info = am?.getHistoricalProcessExitReasons(ctx.packageName,0,0)?.filter { it.processName == ctx.packageName }?.maxByOrNull { it.timestamp }
      if (info == null) null else mapOf(
        "time" to info.timestamp.toDouble(),
        "reason" to when (info.reason) {
          android.app.ApplicationExitInfo.REASON_CRASH -> "오류로 꺼짐"
          android.app.ApplicationExitInfo.REASON_CRASH_NATIVE -> "네이티브 오류로 꺼짐"
          android.app.ApplicationExitInfo.REASON_ANR -> "응답 없음(멈춤)으로 꺼짐"
          android.app.ApplicationExitInfo.REASON_LOW_MEMORY -> "메모리 부족으로 꺼짐"
          android.app.ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "배터리·자원을 너무 많이 써서 꺼짐"
          else -> ""
        },
        "detail" to (info.description ?: ""),
        "pss" to (info.pss / 1024).toDouble(),
      )
    }
    // TTS 결과를 폰의 Download 폴더에 저장 (권한 필요 없음, 안드로이드 10 이상). 같은 이름이 있으면 안드로이드가 번호를 붙임
    // 프로필 사진: 폰의 앨범(사진 고르기 화면)을 열어 고른 사진을 캐시에 복사해 file:// 경로로 돌려줌 (권한 필요 없음, 12-30 하린님)
    AsyncFunction("pickPhoto") { promise: expo.modules.kotlin.Promise ->
      val activity = appContext.currentActivity ?: throw IllegalStateException("앱 화면을 찾지 못했어요.")
      photoPromise?.resolve(null)
      photoPromise = promise
      val intent = if (android.os.Build.VERSION.SDK_INT >= 33 || android.provider.MediaStore.getPickImagesMaxLimit() > 0)
        Intent(android.provider.MediaStore.ACTION_PICK_IMAGES)
      else Intent(Intent.ACTION_PICK, android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI).setType("image/*")
      runCatching { activity.startActivityForResult(intent, PHOTO_REQ) }.onFailure {
        // 앨범 화면이 없는 폰: 일반 사진 고르기
        runCatching { activity.startActivityForResult(Intent(Intent.ACTION_GET_CONTENT).setType("image/*"), PHOTO_REQ) }
          .onFailure { e -> photoPromise = null; promise.reject("ERR_PHOTO", e.message ?: "사진 고르기를 열지 못했어요.", e) }
      }
    }

    OnActivityResult { activity, payload ->
      if (payload.requestCode != PHOTO_REQ) return@OnActivityResult
      val p = photoPromise ?: return@OnActivityResult
      photoPromise = null
      val uri = payload.data?.data
      if (payload.resultCode != android.app.Activity.RESULT_OK || uri == null) { p.resolve(null); return@OnActivityResult }
      runCatching {
        val out = java.io.File(activity.cacheDir, "photo-${System.currentTimeMillis()}.jpg")
        activity.contentResolver.openInputStream(uri)!!.use { i -> out.outputStream().use { i.copyTo(it) } }
        "file://" + out.absolutePath
      }.onSuccess { p.resolve(it) }.onFailure { e -> p.reject("ERR_PHOTO", e.message ?: "사진을 읽지 못했어요.", e) }
    }

    AsyncFunction("saveToDownloads") { src: String, name: String ->
      val input = java.io.File(android.net.Uri.parse(src).path ?: src)
      if (android.os.Build.VERSION.SDK_INT < 29) throw IllegalStateException("이 폰에서는 Download 폴더에 바로 저장할 수 없어요.")
      val values = android.content.ContentValues().apply {
        put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "audio/wav")
        put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS)
        put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val resolver = ctx.contentResolver
      val uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("Download 폴더에 파일을 만들지 못했어요.")
      try {
        resolver.openOutputStream(uri)?.use { out -> input.inputStream().use { it.copyTo(out) } }
          ?: throw IllegalStateException("Download 폴더에 쓰지 못했어요.")
        values.clear(); values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
      } catch (e: Exception) { resolver.delete(uri, null, null); throw e }
      name
    }
    Function("setBtMic") { on: Boolean -> CallBus.current?.setBtMic(on); Unit }
    Function("setNoiseCut") { on: Boolean -> CallBus.current?.setNoiseCut(on); Unit }
    // 이 폰에 메아리 제거가 있는지 (실시간 변환 스피커 모드에서 씀)
    Function("aecAvailable") { android.media.audiofx.AcousticEchoCanceler.isAvailable() }
    // 통화 기록용 (소리·동작과 무관): 온도 상태, 앱이 쓸 수 있는 코어, 지금 일하는 스레드가 있는 코어, 코어별 속도(MHz)
    Function("perfInfo") { PerfInfo.read(ctx) }
    Function("setMonitor") { on: Boolean -> CallBus.current?.monitor = on; Unit }
    Function("stop") { ctx.stopService(Intent(ctx,CallWatch::class.java)); Unit }
    Function("deliver") { key: String, seq: Int, pcm: TypedArray ->
      // 소리 바이트를 글자로 바꾸지 않고 바로 받음. JS 메모리는 이 함수 안에서만 쓸 수 있어 여기서 복사
      val audio = ByteArray(pcm.byteLength)
      if (audio.isNotEmpty()) pcm.toDirectBuffer().get(audio)
      CallBus.current?.deliver(key,seq,audio)
      Unit
    }
  }
}
