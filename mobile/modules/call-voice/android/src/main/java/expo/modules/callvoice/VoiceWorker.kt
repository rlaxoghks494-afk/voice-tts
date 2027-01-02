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
internal const val GUARD = 9
internal const val CHOOSE = 10 // 팝업에서 통화 앱을 직접 바꿈
internal const val BT_MIC = 11 // 앱에서 블루투스 마이크 옵션을 바꿈 (다음 연결부터)
internal const val NOISE_CUT = 12 // 주변 소리 막기: 폰 잡음 제거를 마이크에 걸기 (바로 적용)
internal const val WANT_MS = 30000L // 통화가 이만큼 없으면 변환 요청을 지움
internal const val HOLD_MS = 8000L // 인터넷 통화 앱이 마이크를 잠깐 닫아도 통화가 이어지는 것으로 보는 시간

internal fun shellContext(app: Context): Context {
    // 오디오 호출자는 실제 실행 UID 2000의 셸 패키지여야 한다.
    val context = object : ContextWrapper(app.createPackageContext("com.android.shell",0)) {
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
    return context
}

/** 사용자 승인으로 시작한 Shizuku와 앱 사이의 전용 바인더. */
class VoiceWorker(private val app: Context) : Binder() {
  private val handler = Handler(HandlerThread("call-watch").apply { start() }.looper)
  private var client: Messenger? = null
  private val gate = CallGate()
  private val selected = mutableMapOf<Int,String>()
  private var auto = false
  private var btMic = false // 블루투스 이어폰 마이크로 받기 (옵션)
  private var noiseCut = false // 주변 소리 막기 (옵션)
  private var preferred: String? = null // 팝업에서 고른 통화 앱
  private var candidates: List<String> = emptyList() // 지금 통화 모드에서 마이크를 쓰는 통화 앱 후보
  private lateinit var context: Context
  private lateinit var audio: AudioManager
  private var phone = false
  private var route: MicRoute? = null
  private var probe: PhoneRoute? = null
  private var guardService: IBinder? = null
  private var guard: GuardLink? = null
  private var capturing = false
  private var failed = false
  private var want: String? = null // 사용자가 변환을 고른 통화 앱 (연결되면 자동 적용)
  private var lastTry = 0L
  private var lastUsers: String? = null
  private var sent = 0
  private var received = 0
  private var mark = 0L
  private var lastSeen = 0L // 선택한 앱이 마지막으로 마이크를 쓰던 시각
  private var failedAt = 0L // 변환이 멈춘 시각 (자동 다시 시작용)
  private var retries = 0 // 연달아 자동으로 다시 시작한 횟수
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
          BT_MIC -> { btMic = packet.getBoolean("on"); route?.setBtMic(btMic) }
          NOISE_CUT -> { noiseCut = packet.getBoolean("on"); route?.noiseCut(noiseCut) }
          CHOOSE -> preferred = packet.getString("pkg") // 다음 확인(0.5초 안)에 그 앱으로 바꿈
          GUARD -> guardService = packet.getBinder("service")
          OUTPUT -> if (capturing && gate.accepts(packet.getInt("epoch")) && !failed) {
            val bytes = packet.getByteArray("audio")
            val seq = packet.getInt("seq")
            // 늦게 온 예전 조각은 버리고, 앱이 건너뛴 번호는 그대로 따라감 (멈추지 않음)
            if (seq < received) Unit
            else if (seq >= sent || bytes == null || route?.offer(bytes) != true)
              fail("변환 오류")
            else {
              received = seq
              mark = SystemClock.elapsedRealtime()
              if (received == 40) retries = 0 // 20초 넘게 잘 이어지면 다시 시작 횟수를 초기화
              if (received++ == 0 && route?.recorderFeed == null) status(if (gate.target == PHONE)
                "변환 목소리 보내는 중" else "변환 목소리 보내는 중 · 통화 앱 연결 확인됨")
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
    context = shellContext(app)
    check(context.checkSelfPermission("android.permission.MODIFY_AUDIO_ROUTING") == 0)
    audio = checkNotNull(context.getSystemService(AudioManager::class.java))
    btMic = packet.getBoolean("btMic",false)
    noiseCut = packet.getBoolean("noiseCut",false)
    val pm = context.packageManager
    for (pkg in packet.getStringArrayList("apps").orEmpty()) {
      if (pkg == PHONE) { phone = true; continue }
      if (pkg == AUTO) { auto = true; continue }
      val id = runCatching { pm.getApplicationInfo(pkg,0).uid }.getOrNull() ?: continue
      if (id >= 10000 && id != app.applicationInfo.uid && pm.getPackagesForUid(id)?.singleOrNull() == pkg) selected[id] = pkg
    }
    check(selected.isNotEmpty() || phone || auto)
    // 통화가 없을 때는 되풀이해서 확인하지 않고, 안드로이드가 통화 모드나 마이크 사용이 바뀌었다고 알려 줄 때만 확인 (12-31 유인나님)
    audio.addOnModeChangedListener({ handler.post(it) },{ wake() })
    audio.registerAudioRecordingCallback(object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) = wake()
    },handler)
    post(READY)
    poll()
  }

  private fun status(label: String) = post(STATE,Bundle().apply {
    putString("target",gate.target)
    putString("label",label)
    putBoolean("failed",failed)
    putStringArrayList("others",ArrayList(candidates.filter { it != gate.target }))
  }, if (gate.converting) 1 else 0)

  private fun reset(): Boolean {
    val closed = runCatching { route?.close() }.isSuccess
    route = null
    runCatching { probe?.close() }
    probe = null
    val restored = runCatching { guard?.restore() }.isSuccess
    guard = null
    capturing = false
    failed = false
    sent = 0
    received = 0
    check(closed)
    return restored
  }

  private fun inputs() = audio.activeRecordingConfigurations.mapNotNull { config ->
    val id = uid.invoke(config) as Int
    if (id == Process.myUid()) return@mapNotNull null
    Triple(id,name.invoke(config) as? String ?: "",config)
  }

  private fun select(epoch: Int, enable: Boolean) {
    val pkg = gate.target ?: return
    // 멈춘 상태에서 변환 목소리를 다시 누르면 처음부터 다시 연결
    if (enable && failed && gate.converting && epoch == gate.epoch) { retries = 0; gate.select(epoch,false); select(gate.epoch,true); return }
    if (!gate.select(epoch,enable)) return
    if (!reset()) {
      if (enable) gate.select(gate.epoch,false)
      status("송신 설정 복구 미확인 · 전화 음성을 확인하세요")
      return
    }
    if (!enable) { want = null; retries = 0; status("내 목소리"); return }
    if (pkg == PHONE) {
      probe = PhoneRoute(context,audio)
      status("송신 경로 확인 중 · 아직 원음이 들립니다")
      return
    }
    want = pkg
    status("경로 확인 중 · 원음 주의")
    var step = "준비"
    try {
      val id = selected.entries.single { it.value == pkg }.key
      check(context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == 0)
      val all = inputs()
      val active = all.filter { it.first == id } // 다른 앱(예: 삼성 음성 녹음)이 마이크를 같이 써도 통화 앱만 봄
      val recorders = all.filter { it.second in COMPANIONS }.map { it.first }.toSet()
      // 통화 앱이 아직 연결 중이라 마이크가 준비되지 않았으면 실패로 끝내지 않고,
      // 통화가 잡히는 대로 자동으로 변환 목소리로 바꿉니다.
      val modeOk = audio.mode == AudioManager.MODE_IN_COMMUNICATION || audio.mode == AudioManager.MODE_NORMAL
      if (!modeOk || audio.isMicrophoneMute ||
        active.isEmpty() || !active.all { it.first == id && it.second == pkg }) {
        gate.select(gate.epoch,false)
        status("통화가 연결되면 변환 목소리로 바뀝니다 · 그 전엔 원음 주의")
        return
      }
      if (gate.detect(pkg,active.map { it.third.clientAudioSessionId }.toSet())) {
        status("통화가 연결되면 변환 목소리로 바뀝니다 · 그 전엔 원음 주의")
        return
      }
      step = "앱 확인"
      check(context.packageManager.getPackagesForUid(id)?.singleOrNull() == pkg)
      step = "가상 마이크 만들기"
      val link = MicRoute(context,audio,btMic,noiseCut)
      route = link
      // 통화 중이면 삼성 음성 녹음에도 변환음을 같이 넣음(통화 앱 형식 그대로). 통화가 아닐 때 녹음 앱만 쓰면
      // 그 앱이 마이크를 연 채널 수(모노/스테레오)에 맞춰 엶: 형식이 다르면 녹음 앱에 빈 소리만 갔을 수 있음 (12-30, 폰 확인 전)
      val idleTarget = audio.mode == AudioManager.MODE_NORMAL
      val stereo = idleTarget && active.any { it.third.clientFormat.channelCount >= 2 }
      link.open(id, if (idleTarget) emptyList() else recorders, stereo,
        recorder = idleTarget && pkg == "com.sec.android.app.voicenote")
      mark = SystemClock.elapsedRealtime()
    } catch (e: Throwable) {
      // 어디서 막혔는지 화면에 보여 줍니다 (원인 찾기용)
      val why = (e.cause ?: e).let { it.javaClass.simpleName + (it.message?.let { m -> ": " + m.take(50) } ?: "") }
      fail("전환 실패($step · $why)")
    }
  }

  private fun fail(reason: String) {
    if (failed) return
    failed = true
    failedAt = SystemClock.elapsedRealtime()
    route?.silence()
    status(if (gate.target == PHONE) "$reason · 변환 중단 · 내 목소리를 눌러 복귀하세요"
      else "$reason · 원음 주의 · 내 목소리로 복귀 가능")
  }

  private fun capture(link: MicRoute) {
    val epoch = gate.epoch
    try {
      link.capture({ block ->
        handler.post {
          if (gate.accepts(epoch) && !failed) {
            // 조각이 늦어도 앱 쪽에서 건너뛰며 따라잡으므로 5초(10조각) 넘게 밀릴 때만 멈춤
            if (sent - received >= 10) fail("변환 지연")
            else try { post(INPUT,Bundle().apply { putByteArray("audio",block); putInt("rate",link.rate); putBoolean("phone",link.onPhone); putString("mic",link.micLabel + link.targetInfo + link.recorderFeed?.info().orEmpty()) },sent++) }
            catch (_: Throwable) { shutdown() }
          }
        }
      }, { reason -> handler.post { if (gate.accepts(epoch)) fail(reason) } })
      capturing = true
      mark = SystemClock.elapsedRealtime()
      status(if (gate.target == PHONE) "변환 준비 중"
        else "변환 준비 중 · 원음 주의")
    } catch (_: Throwable) { fail("마이크 연결 실패") }
  }

  private fun inspect(test: PhoneRoute) {
    val result = try {
      val activeGuard = guard
      if (activeGuard != null) {
        activeGuard.verify()
        test.validate(!failed)
        if (!failed && SystemClock.elapsedRealtime() - mark > 4000) fail("변환 응답 없음")
        return
      }
      val track = test.step() ?: return
      if (!supportsPhoneVoice()) throw PhoneProblem("송신 경로 확인 · 이 기기는 검사만 지원")
      requirePhone(context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == 0, "마이크 권한 없음")
      val control = GuardLink(guardService ?: throw PhoneProblem("송신 보호 서비스 미연결"))
      guard = control
      control.arm()
      test.validate(true)
      val link = MicRoute(context,audio,btMic,noiseCut)
      route = link
      link.usePhoneTrack(track, test)
      capture(link)
      return
    } catch (e: PhoneProblem) { e.label }
      catch (_: Throwable) { "전화 전환 중단" }
    val restored = reset()
    gate.select(gate.epoch,false)
    status(if (restored) "$result · 원음 주의" else "송신 설정 복구 미확인 · 전화 음성을 확인하세요")
  }

  private val pollTask = Runnable { poll() }
  private var asleep = false
  private fun wake() { if (asleep) { asleep = false; handler.post(pollTask) } }

  private fun poll() {
    try {
      val mode = audio.mode
      val voip = mode == AudioManager.MODE_IN_COMMUNICATION
      // 통화가 아닐 때도 마이크를 쓰는 앱(녹음 앱, 음성 메시지, 방송 앱 등)이 있으면 그 앱에 변환 목소리를 넣습니다.
      // 호출어를 늘 듣는 음성 비서(AUTO_SKIP)와 이 앱 자신은 빼요.
      val idle = mode == AudioManager.MODE_NORMAL
      val active = if ((voip && (auto || selected.isNotEmpty())) || idle) inputs() else emptyList()
      val idleApps = if (idle) active.map { it.first to it.second }.distinct().filter { (id, name) ->
        // 삼성 음성 녹음만 쓸 때는 팝업을 띄우지 않음: 변환을 켜면 안드로이드가 녹음 앱을 막아 무음으로 녹음됨 (12-30 하린님). 원래 목소리로 녹음됨
        id >= 10000 && id != app.applicationInfo.uid && name !in AUTO_SKIP && name !in COMPANIONS &&
          context.packageManager.getPackagesForUid(id)?.singleOrNull() == name
      } else emptyList()
      for ((id, name) in idleApps) selected[id] = name
      if (auto) for ((id, name) in active.map { it.first to it.second }.distinct()) {
        if (id in selected || id < 10000 || id == app.applicationInfo.uid || name in AUTO_SKIP || name in COMPANIONS) continue
        if (context.packageManager.getPackagesForUid(id)?.singleOrNull() == name) selected[id] = name
      }
      val pairs = active.map { it.first to it.second }
      val found = if (voip) pairs.distinct().filter { (id, name) -> selected[id] == name && name !in COMPANIONS }.map { it.second }.distinct() else emptyList()
      if (preferred != null && preferred !in found && SystemClock.elapsedRealtime() - lastSeen > HOLD_MS) preferred = null
      // 지금 잡은 앱이 계속 마이크를 쓰면 그대로, 아니면 처음 보이는 앱
      val recorder = idleApps.map { it.second }.let { names -> gate.target?.takeIf { it in names } ?: names.firstOrNull() }
      val pkg = recorder ?: callTarget(phone,mode == AudioManager.MODE_IN_CALL,voip,selected,pairs,preferred?.takeIf { it in found } ?: gate.target)
      val changedChoices = found != candidates
      candidates = found
      val now = SystemClock.elapsedRealtime()
      if (pkg != null) lastSeen = now
      // 인터넷 통화 앱은 연결 단계마다 마이크를 잠깐 닫았다 다시 엽니다 (Session의 '통화 준비 1/5 → 2/5' 등).
      // 그 짧은 틈을 통화 종료로 보면 팝업이 사라지고 원래 목소리로 돌아갔습니다. 8초까지는 기다립니다.
      val hold = pkg == null && gate.target != null && gate.target != PHONE && now - lastSeen < HOLD_MS
      val prevTarget = gate.target
      val wasConverting = gate.converting
      val own = if (pkg != null && pkg != PHONE) active.filter { selected[it.first] == pkg } else emptyList()
      if (!hold && gate.detect(pkg,own.map { it.third.clientAudioSessionId }.toSet())) {
        val restored = reset()
        status(when {
          !restored -> "송신 설정 복구 미확인 · 전화 음성을 확인하세요"
          pkg != PHONE -> "내 목소리"
          supportsPhoneVoice() -> "내 목소리 · 변환 목소리를 고를 수 있어요"
          else -> "내 목소리 · 수화기에서 경로 검사만 가능"
        })
        // 같은 앱이 마이크를 새로 열었을 뿐이면(같은 통화) 변환 목소리를 다시 연결합니다
        if (restored && wasConverting && pkg != null && pkg != PHONE && pkg == prevTarget) select(gate.epoch,true)
      }
      // 통화가 끝난 지 오래되면 '변환으로 시작' 요청을 지웁니다 (다음 통화에 이어지지 않게)
      if (pkg == null && now - lastSeen > WANT_MS) want = null
      // 연결 전에 변환을 눌렀으면, 통화 앱 마이크가 잡히는 대로 변환을 다시 시도합니다
      if (want != null && pkg == want && !gate.converting && route == null && now - lastTry > 1000) {
        lastTry = now
        select(gate.epoch,true)
      }
      // 진단: 인터넷 통화 중인데 선택한 앱을 못 찾으면, 지금 마이크를 쓰는 앱 이름을 알림에 보여 줍니다
      if (voip && pkg == null && gate.target == null) {
        val users = active.map { it.second }.distinct().sorted()
        val key = users.joinToString(",")
        if (key != lastUsers) {
          lastUsers = key
          val names = users.map { p -> runCatching { context.packageManager.run { getApplicationLabel(getApplicationInfo(p,0)).toString() } }.getOrDefault(p) + " ($p)" }
          status(if (names.isEmpty()) "통화 앱을 찾지 못함 · 마이크를 쓰는 앱 없음" else "통화 앱을 찾지 못함 · 마이크 사용 중: " + names.joinToString(", "))
        }
      } else lastUsers = null
      // 통화 중 마이크를 쓰는 통화 앱 후보가 바뀌면 팝업의 '앱 바꾸기' 목록을 새로 보냄
      if (changedChoices && gate.target != null && gate.target != PHONE) status(if (gate.converting) "변환 목소리" else "내 목소리")
      // 통화 중 변환이 멈추면(변환 지연·응답 없음·마이크 오류 등) 1.5초 뒤 자동으로 다시 연결합니다.
      // 인터넷 통화와 기본 전화 모두. 내 목소리 → 변환 목소리를 다시 누른 것과 같은 순서라,
      // 기본 전화는 송신 경로 확인·보호 장치를 처음부터 다시 거칩니다.
      // 연달아 5번까지만 (계속 실패하면 멈춘 채로 두고 알림에 이유를 보여 줌)
      if (failed && gate.converting && pkg != null && pkg == gate.target &&
        now - failedAt > 1500 && retries < 5) {
        retries++
        gate.select(gate.epoch,false)
        select(gate.epoch,true) // 새 연결(새 번호)이라 앱 쪽 변환도 처음부터 다시 받음
        if (route != null || probe != null) status("변환이 끊겨 다시 연결하는 중 ($retries/5) · 잠깐 원음 주의")
      }
      probe?.let { inspect(it) }
      val link = route
      if (!hold && pkg != PHONE && link != null && !failed) {
        val elapsed = SystemClock.elapsedRealtime() - mark
        val linked = own.isNotEmpty() && own.all { link.connected(it.third) }
        // 대상 앱이 마이크를 연 형식·경로·막힘 여부 (바뀔 때만 통화 기록에 남음)
        link.targetInfo = own.firstOrNull()?.third?.let { c ->
          val silenced = if (link.recorderFeed == null) c.isClientSilenced else own.any { it.third.isClientSilenced }
          " to=${c.clientFormat.sampleRate}x${c.clientFormat.channelCount} src=${c.audioSource} dev=${c.audioDevice?.type ?: -1} sil=${if (silenced) 1 else 0} ch=${link.channels}"
        } ?: ""
        when {
          audio.isMicrophoneMute -> fail("마이크 음소거")
          !linked && (capturing || elapsed > 1800) -> fail("가상 마이크 연결 실패")
          !linked -> link.warmup()
          !capturing -> capture(link)
          elapsed > 4000 -> fail("변환 응답 없음")
          else -> link.recorderFeed?.changedLabel(own.any { it.third.isClientSilenced })?.let { status(it) }
        }
      }
      // 통화 모드도 아니고 잡은 앱도, 기다리는 요청도 없으면 다음 신호(wake)까지 쉼
      asleep = idle && gate.target == null && want == null && preferred == null
      if (!asleep) handler.postDelayed(pollTask,if (probe != null) 40L else if (gate.target == null) 450L else 180L)
    } catch (_: Throwable) { shutdown(true) }
  }

  private fun shutdown(error: Boolean = false): Nothing {
    runCatching { reset() }
    if (error) runCatching { post(ERROR) }
    exitProcess(0)
  }
}
