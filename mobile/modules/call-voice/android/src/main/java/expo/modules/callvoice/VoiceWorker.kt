package expo.modules.callvoice

import android.app.Application
import android.content.*
import android.media.*
import android.os.*
import android.os.Process
import kotlin.system.exitProcess

internal const val START = 1
internal const val SELECT = 2
internal const val OUTPUT = 3
internal const val STOP = 4
internal const val STATE = 5
internal const val INPUT = 6
internal const val ERROR = 7
internal const val READY = 8

/** 사용자 승인으로 시작한 Shizuku와 앱 사이의 전용 바인더. */
class VoiceWorker(private val app: Context) : Binder() {
  private val handler = Handler(HandlerThread("call-watch").apply { start() }.looper)
  private var client: Messenger? = null
  private val gate = CallGate()
  private val selected = mutableMapOf<Int,String>()
  private lateinit var context: Context
  private lateinit var audio: AudioManager
  private var phone = false
  private var route: MicRoute? = null
  private var probe: PhoneRoute? = null
  private var capturing = false
  private var failed = false
  private var sent = 0
  private var received = 0
  private var mark = 0L
  private val uid by lazy { AudioRecordingConfiguration::class.java.getMethod("getClientUid") }
  private val name by lazy { AudioRecordingConfiguration::class.java.getMethod("getClientPackageName") }

  override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
    if (code == 16777115) { handler.post { shutdown() }; return true }
    if (code == INTERFACE_TRANSACTION) return super.onTransact(code,data,reply,flags)
    check(getCallingUid() == app.applicationInfo.uid && Process.myUid() == 2000)
    val packet = data.readBundle(javaClass.classLoader) ?: return false
    handler.post {
      try {
        when (code) {
          START -> start(packet)
          SELECT -> select(packet.getInt("epoch"),packet.getBoolean("enable"))
          OUTPUT -> if (gate.target != PHONE && gate.accepts(packet.getInt("epoch")) && !failed) {
            val bytes = packet.getByteArray("audio")
            if (packet.getInt("seq") != received || bytes == null || route?.offer(bytes) != true)
              fail("변환 지연 또는 오류")
            else {
              mark = SystemClock.elapsedRealtime()
              if (received++ == 0) status("변환 음성 전달 중 · 상대방 수신 미확인")
            }
          }
          STOP -> shutdown()
        }
      } catch (_: Throwable) { shutdown(true) }
    }
    return true
  }

  private fun post(kind: Int, data: Bundle = Bundle(), arg: Int = 0) {
    client?.send(Message.obtain(null,kind,gate.epoch,arg).also { it.data = data })
  }

  private fun start(packet: Bundle) {
    check(client == null)
    val binder = checkNotNull(packet.getBinder("owner"))
    binder.linkToDeath({ handler.post { shutdown() } },0)
    client = Messenger(binder)
    // 오디오 호출자는 실제 실행 UID 2000의 셸 패키지여야 한다.
    context = object : ContextWrapper(app.createPackageContext("com.android.shell",0)) {
      override fun getApplicationContext(): Context = this
      override fun getOpPackageName() = "com.android.shell"
      override fun getAttributionSource(): AttributionSource = AttributionSource.Builder(Process.myUid())
        .setPid(Process.myPid()).setPackageName(packageName).build()
    }
    check(context.applicationInfo.uid == Process.myUid())
    val application = object : Application() { init { attachBaseContext(context) } }
    val at = Class.forName("android.app.ActivityThread")
    at.getDeclaredField("mInitialApplication").apply { isAccessible = true }
      .set(at.getMethod("currentActivityThread").invoke(null),application)
    check(context.checkSelfPermission("android.permission.MODIFY_AUDIO_ROUTING") == 0)
    audio = checkNotNull(context.getSystemService(AudioManager::class.java))
    val pm = context.packageManager
    for (pkg in packet.getStringArrayList("apps").orEmpty()) {
      if (pkg == PHONE) { phone = true; continue }
      val id = runCatching { pm.getApplicationInfo(pkg,0).uid }.getOrNull() ?: continue
      if (id >= 10000 && id != app.applicationInfo.uid && pm.getPackagesForUid(id)?.singleOrNull() == pkg) selected[id] = pkg
    }
    check(selected.isNotEmpty() || phone)
    post(READY)
    poll()
  }

  private fun status(label: String) = post(STATE,Bundle().apply {
    putString("target",gate.target)
    putString("label",label)
    putBoolean("failed",failed)
  }, if (gate.converting) 1 else 0)

  private fun reset() {
    probe?.close()
    probe = null
    route?.close()
    route = null
    capturing = false
    failed = false
    sent = 0
    received = 0
  }

  private fun inputs() = audio.activeRecordingConfigurations.mapNotNull { config ->
    val id = uid.invoke(config) as Int
    if (id == Process.myUid()) return@mapNotNull null
    Triple(id,name.invoke(config) as? String ?: "",config)
  }

  private fun select(epoch: Int, enable: Boolean) {
    val pkg = gate.target ?: return
    if (!gate.select(epoch,enable)) return
    reset()
    if (!enable) { status("내 목소리"); return }
    if (pkg == PHONE) {
      probe = PhoneRoute(context,audio)
      status("송신 경로 검사 중 · 내 목소리가 들립니다")
      return
    }
    status("경로 확인 중 · 원음 주의")
    try {
      val id = selected.entries.single { it.value == pkg }.key
      check(audio.mode == AudioManager.MODE_IN_COMMUNICATION && !audio.isMicrophoneMute)
      check(context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == 0)
      val active = inputs()
      check(active.isNotEmpty() && active.all { it.first == id && it.second == pkg })
      if (gate.detect(pkg,active.map { it.third.clientAudioSessionId }.toSet())) {
        status("내 목소리")
        return
      }
      check(context.packageManager.getPackagesForUid(id)?.singleOrNull() == pkg)
      val link = MicRoute(context,audio)
      route = link
      link.open(id)
      mark = SystemClock.elapsedRealtime()
    } catch (_: Throwable) { fail("전환 실패") }
  }

  private fun fail(reason: String) {
    if (failed) return
    failed = true
    route?.silence()
    status("$reason · 원음 주의 · 내 목소리로 복귀 가능")
  }

  private fun capture(link: MicRoute) {
    val epoch = gate.epoch
    try {
      link.capture({ block ->
        handler.post {
          if (gate.accepts(epoch) && !failed) {
            if (sent - received >= 3) fail("변환 지연")
            else try { post(INPUT,Bundle().apply { putByteArray("audio",block) },sent++) }
            catch (_: Throwable) { shutdown() }
          }
        }
      }, { handler.post { if (gate.accepts(epoch)) fail("마이크 오류") } })
      capturing = true
      mark = SystemClock.elapsedRealtime()
      status("변환 준비 중 · 원음 주의")
    } catch (_: Throwable) { fail("마이크 연결 실패") }
  }

  private fun inspect(test: PhoneRoute) {
    val result = try { test.step() ?: return }
      catch (e: PhoneProblem) { e.label }
      catch (_: Throwable) { "전화 경로 확인 불가" }
    reset()
    gate.select(gate.epoch,false)
    status("$result · 원음 차단 안 함")
  }

  private fun poll() {
    try {
      val mode = audio.mode
      val voip = mode == AudioManager.MODE_IN_COMMUNICATION
      val active = if (voip && selected.isNotEmpty()) inputs() else emptyList()
      val pkg = callTarget(phone,mode == AudioManager.MODE_IN_CALL,voip,selected,active.map { it.first to it.second })
      if (gate.detect(pkg,active.map { it.third.clientAudioSessionId }.toSet())) {
        reset()
        status(if (pkg == PHONE) "내 목소리 · 수화기에서 경로 검사만 가능" else "내 목소리")
      }
      probe?.let { inspect(it) }
      val link = route
      if (link != null && !failed) {
        val elapsed = SystemClock.elapsedRealtime() - mark
        val linked = active.isNotEmpty() && active.all { link.connected(it.third) }
        when {
          audio.isMicrophoneMute -> fail("마이크 음소거")
          !linked && (capturing || elapsed > 1800) -> fail("가상 마이크 연결 실패")
          !linked -> link.warmup()
          !capturing -> capture(link)
          elapsed > 4000 -> fail("변환 응답 없음")
        }
      }
      handler.postDelayed({ poll() },if (probe != null) 40L else if (gate.target == null) 450L else 180L)
    } catch (_: Throwable) { shutdown(true) }
  }

  private fun shutdown(error: Boolean = false): Nothing {
    runCatching { reset() }
    if (error) runCatching { post(ERROR) }
    exitProcess(0)
  }
}
