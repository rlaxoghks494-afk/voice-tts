package expo.modules.callvoice

import android.content.Context
import android.media.AudioManager
import android.os.*
import android.os.Process
import kotlin.system.exitProcess

internal fun supportsPhoneVoice() = Build.MANUFACTURER.equals("samsung", true) &&
  Build.MODEL == "SM-F971N" && Build.VERSION.SDK_INT == 37

private const val ARM = 1
private const val CHECK = 2
private const val RESTORE = 3

// 워커와 별도 Shizuku 프로세스에서 실행한다. 연결이 끊겨도 통화를 강제로 끊지 않는다.
class PhoneGuard(private val app: Context) : Binder() {
  private val timer = Handler(HandlerThread("phone-restore").apply { start() }.looper)
  private var owner: IBinder? = null
  private var tx: PhoneMute? = null
  private val death = IBinder.DeathRecipient { timer.post { synchronized(this) {
    if (owner?.isBinderAlive != true) release()
  } } }
  private val watch = object : Runnable {
    override fun run() = synchronized(this@PhoneGuard) {
      if (tx?.expired(SystemClock.elapsedRealtime()) == true || owner?.isBinderAlive != true) release()
      else timer.postDelayed(this, 250)
      Unit
    }
  }

  private fun release(): Boolean {
    timer.removeCallbacks(watch)
    val restored = runCatching { tx?.restore() }.isSuccess
    if (!restored && tx?.owned == true) {
      timer.postDelayed(watch, 250)
      return false
    }
    owner?.let { runCatching { it.unlinkToDeath(death, 0) } }
    tx = null
    owner = null
    return restored
  }

  private fun arm(client: IBinder) {
    requirePhone(supportsPhoneVoice() && owner == null, "송신 제어를 시작할 수 없습니다")
    val context = shellContext(app)
    val audio = AudioManager::class.java.getConstructor(Context::class.java).newInstance(context)
    val api = AudioManager::class.java
    val mode = api.getMethod("semGetVoiceTxControlMode")
    val set = api.getMethod("setAudioServiceConfig", String::class.java)
    val read = api.getMethod("getAudioServiceConfig", String::class.java)
    val key = "l_voice_tx_control_mode"
    requirePhone(api.getMethod("semIsCallTranslationEnabled").invoke(audio) == false, "삼성 통화 통역을 먼저 꺼 주세요")
    requirePhone(api.getMethod("isPstnCallAudioInterceptable").invoke(audio) == true, "전화 오디오 전환 미지원")
    val control = PhoneMute({ mode.invoke(audio) as Int }, { value ->
      set.invoke(null, "$key=$value")
      requirePhone(read.invoke(null, key) == value.toString(), "송신 설정 응답 확인 실패")
    })
    phoneStatus(context).check(audio.mode == AudioManager.MODE_IN_CALL)
    requirePhone(!audio.isMicrophoneMute && audio.communicationDevice?.type ==
      android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, "음소거 해제 후 수화기를 사용하세요")
    requirePhone(read.invoke(null, key) == "0", "삼성 송신 상태 확인 불가")
    client.linkToDeath(death, 0)
    owner = client
    tx = control
    timer.postDelayed(watch, 250)
    control.arm(SystemClock.elapsedRealtime())
  }

  @Synchronized
  override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
    if (code == 16777115) {
      repeat(3) { if (release()) exitProcess(0) }
      exitProcess(1)
    }
    if (code == INTERFACE_TRANSACTION) return super.onTransact(code,data,reply,flags)
    if (Process.myUid() != 2000 || getCallingUid() != 2000 || reply == null) return false
    val client = data.readStrongBinder() ?: return false
    if (owner != null && owner != client) return false
    val error = try {
      when (code) {
        ARM -> arm(client)
        CHECK -> checkNotNull(tx).renew(SystemClock.elapsedRealtime())
        RESTORE -> requirePhone(release(), "송신 설정 복구 실패")
        else -> return false
      }
      null
    } catch (e: Throwable) {
      if (!release()) "송신 설정 복구 실패 · 통화 상태 확인 필요"
      else (e as? PhoneProblem)?.label ?: "삼성 송신 제어 접근 실패"
    }
    reply.writeString(error)
    return true
  }
}

internal class GuardLink(private val remote: IBinder) {
  private val token = Binder()
  private var next = 0L
  private var armed = false
  private fun request(code: Int) {
    val data = Parcel.obtain()
    val reply = Parcel.obtain()
    try {
      data.writeStrongBinder(token)
      requirePhone(remote.transact(code, data, reply, 0) && reply.dataAvail() > 0, "송신 보호 서비스 연결 실패")
      reply.readString()?.let { throw PhoneProblem(it) }
    } finally { data.recycle(); reply.recycle() }
  }
  fun arm() {
    request(ARM)
    armed = true
  }
  fun verify() {
    val now = SystemClock.elapsedRealtime()
    requirePhone(remote.isBinderAlive, "송신 보호 서비스 중단")
    if (now >= next) { request(CHECK); next = now + 200 }
  }
  fun restore() {
    try { request(RESTORE) }
    catch (e: Exception) {
      if (!armed || remote.isBinderAlive) throw e
      // 복구 서비스 자체가 종료된 경우에만 워커가 이 세션의 차단 상태를 해제한다.
      val api = AudioManager::class.java
      val key = "l_voice_tx_control_mode"
      val read = api.getMethod("getAudioServiceConfig", String::class.java)
      when (read.invoke(null, key)) {
        "0" -> return
        "1" -> api.getMethod("setAudioServiceConfig", String::class.java).invoke(null, "$key=0")
        else -> throw e
      }
      check(read.invoke(null, key) == "0")
    }
  }
}
