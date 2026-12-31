package expo.modules.callvoice

import android.app.*
import android.content.*
import android.os.*
import android.provider.Settings
import android.media.*
import android.util.Base64
import rikka.shizuku.Shizuku
import java.util.UUID

internal object CallBus {
  @Volatile var send: ((String,Map<String,Any>) -> Unit)? = null
  @Volatile var current: CallWatch? = null
  @Volatile var status = "꺼짐"
  var inCall = false
  fun report(text: String, active: Boolean, call: Boolean = false) {
    status = text
    inCall = active && call
    send?.invoke("callStatus",mapOf("active" to active,"text" to text,"inCall" to inCall))
  }
}

class CallWatch : Service(), ServiceConnection {
  private val main = Handler(Looper.getMainLooper())
  private val session = UUID.randomUUID().toString()
  private var epoch = -1
  private val key get() = session + "/" + epoch
  private var remote: IBinder? = null
  private var ending = false
  private var ready = false
  private var apps = arrayListOf<String>()
  private var btMic = false
  /** 이어폰으로 내 변환 목소리 듣기 (옵션, 통화 중에도 켜고 끌 수 있음). 스피커·수화기에선 메아리 때문에 안 틀어요 */
  @Volatile var monitor = false
  private var noiseCut = false
  // 변환 연결 전(remote 없음)에 보내면 send가 실패를 '전환 중단'으로 처리해 팝업이 바로 꺼졌어요(1.0.7).
  // 연결 전에는 값만 저장하고, 연결될 때 START에 같이 실어 보냅니다
  fun setNoiseCut(on: Boolean) = main.post { noiseCut = on; if (!ending && remote != null) runCatching { send(NOISE_CUT,Bundle().apply { putBoolean("on",on) }) } }
  fun setBtMic(on: Boolean) = main.post { btMic = on; if (!ending && remote != null) runCatching { send(BT_MIC,Bundle().apply { putBoolean("on",on) }) } }
  private var rate = 48000
  private var ear: AudioTrack? = null
  private fun earphone(): Boolean {
    val type = getSystemService(AudioManager::class.java)?.communicationDevice?.type ?: return false
    return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADSET || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || type == AudioDeviceInfo.TYPE_USB_HEADSET
  }
  private fun hear(bytes: ByteArray) {
    if (!monitor || bytes.isEmpty() || !earphone()) return
    val track = ear?.takeIf { it.sampleRate == rate } ?: run {
      runCatching { ear?.release() }
      AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(rate * 2).setTransferMode(AudioTrack.MODE_STREAM).build().also { it.play(); ear = it }
    }
    track.write(bytes,0,bytes.size,AudioTrack.WRITE_NON_BLOCKING)
  }
  private val args by lazy {
    Shizuku.UserServiceArgs(ComponentName(this,VoiceWorker::class.java)).daemon(false)
      .processNameSuffix("voice_calls").debuggable(false).version(3)
  }
  private val guardArgs by lazy {
    Shizuku.UserServiceArgs(ComponentName(this, PhoneGuard::class.java)).daemon(false)
      .processNameSuffix("voice_restore").debuggable(false).version(1)
  }
  private var boundGuard = false
  private var guardBinder: IBinder? = null
  private fun attachGuard() {
    if (!ending && remote != null && guardBinder != null)
      send(GUARD,Bundle().apply { putBinder("service",guardBinder) })
  }
  private val guardConnection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName, service: IBinder) {
      guardBinder = service
      attachGuard()
    }
    override fun onServiceDisconnected(name: ComponentName) { guardBinder = null }
  }
  // 통화 팝업은 다른 프로세스(PopupService)에서 그림. 코어 지키기용 작은 창(Keeper)은 이 프로세스에. 둘을 완전히 분리 (12-30 하린님)
  private val popupReply = Messenger(Handler(Looper.getMainLooper()) { msg ->
    if (!ending) runCatching {
      when (msg.what) {
        PopupService.SELECT -> { val id = msg.data.getInt("epoch"); if (epoch == id) send(SELECT,Bundle().apply { putInt("epoch",id); putBoolean("enable",msg.data.getBoolean("enable")) }) }
        PopupService.CHOOSE -> send(CHOOSE,Bundle().apply { putString("pkg",msg.data.getString("pkg")) })
      }
    }
    true
  })
  private fun popupIntent(action: String) = Intent(this,PopupService::class.java).setAction(action).putExtra("reply",popupReply)
  private val popup = object {
    fun show(pkg: String, epoch: Int, converting: Boolean, failed: Boolean, label: String, others: List<String>) {
      startService(popupIntent("show").putExtra("pkg",pkg).putExtra("epoch",epoch).putExtra("converting",converting)
        .putExtra("failed",failed).putExtra("label",label).putStringArrayListExtra("others",ArrayList(others)))
      Keeper.start(this@CallWatch)
    }
    fun end() { runCatching { startService(popupIntent("end")) }; Keeper.stop() }
    fun hide() { runCatching { startService(popupIntent("hide")) }; Keeper.stop() }
  }
  private val inbox = Messenger(Handler(Looper.getMainLooper()) { msg ->
    if (msg.sendingUid == 2000 && !ending) runCatching { receive(msg) }.onFailure { finish("전환 오류 · 원음 주의") }
    true
  })

  private fun notice(label: String): Notification {
    val stop = PendingIntent.getService(this,1,Intent(this,CallWatch::class.java).setAction("stop"),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    return Notification.Builder(this,"calls").setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("통화 목소리").setContentText(label).setOnlyAlertOnce(true).setOngoing(true)
      .addAction(Notification.Action.Builder(null,"종료",stop).build()).build()
  }

  override fun onBind(intent: Intent?): IBinder? = null
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == "stop" || intent == null) finish()
    else if (!ending && CallBus.current == null) try {
      apps = checkNotNull(intent.getStringArrayListExtra("apps"))
      btMic = intent.getBooleanExtra("btMic",false)
      monitor = intent.getBooleanExtra("monitor",false)
      getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel("calls","통화 목소리",NotificationManager.IMPORTANCE_LOW))
      startForeground(110,notice("연결 중"))
      CallBus.current = this
      CallBus.report("연결 중",true)
      if (PHONE in apps && supportsPhoneVoice()) runCatching {
        Shizuku.bindUserService(guardArgs,guardConnection)
        boundGuard = true
      }
      Shizuku.bindUserService(args,this)
      main.postDelayed({ if (!ready) finish("Shizuku 연결 시간 초과") },12000)
      checkPermissions()
    } catch (_: Throwable) { finish("통화 팝업 시작 실패 · 권한을 확인하세요") }
    return START_NOT_STICKY
  }

  /** 통화 중에만 되풀이하고, 통화가 없을 때는 켤 때와 통화가 잡힐 때만 봄 (대기 중에는 아무것도 돌지 않게, 12-31 유인나님) */
  private val permissionCheck = Runnable { checkPermissions() }
  private fun checkPermissions() {
    main.removeCallbacks(permissionCheck)
    if (ending) return
    if (!Settings.canDrawOverlays(this) || !Shizuku.pingBinder() ||
        runCatching { Shizuku.checkSelfPermission() }.getOrNull() != 0 ||
        checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != 0)
      finish("권한 또는 연결 해제 · 원음 주의")
    else if (CallBus.inCall) main.postDelayed(permissionCheck,1500)
  }

  override fun onServiceConnected(name: ComponentName, service: IBinder) {
    if (ending) return
    remote = service
    try {
      service.linkToDeath({ main.post { finish("연결 종료 · 원음 주의") } },0)
      send(START,Bundle().apply { putBinder("owner",inbox.binder); putStringArrayList("apps",apps); putBoolean("btMic",btMic); putBoolean("noiseCut",noiseCut) })
      attachGuard()
    } catch (_: Throwable) { finish("연결 실패") }
  }
  override fun onServiceDisconnected(name: ComponentName) = finish("연결 해제 · 원음 주의")

  private fun send(code: Int, b: Bundle) {
    if (ending && code != STOP) return
    // 아직 변환 쪽과 연결 전이면 보낼 곳이 없을 뿐 오류가 아님 (설정 값은 연결될 때 START로 같이 감).
    // 예전엔 이걸 실패로 보고 팝업을 꺼 버렸어요(1.0.7)
    if (remote == null) return
    val p = Parcel.obtain()
    try {
      p.writeBundle(b)
      check(remote?.transact(code,p,null,IBinder.FLAG_ONEWAY) == true)
    } catch (_: Throwable) { finish("전환 중단 · 원음 주의") }
    finally { p.recycle() }
  }

  private fun receive(msg: Message) {
    val b = msg.data
    when (msg.what) {
      ERROR -> finish("이 기기에서 통화 경로를 확인할 수 없습니다 · 원음 주의")
      READY, STATE -> {
        ready = true
        if (epoch != msg.arg1) {
          epoch = msg.arg1
          CallBus.send?.invoke("callReset",mapOf("key" to key))
        }
        val target = b.getString("target")
        val label = b.getString("label") ?: "통화 대기 중"
        if (target == null) popup.end() else {
          check(target in apps || AUTO in apps)
          popup.show(target,epoch,msg.arg2 == 1,b.getBoolean("failed"),label,b.getStringArrayList("others").orEmpty())
        }
        val text = label // 대기 중이면 기본 문구, 진단 중이면 마이크를 쓰는 앱 이름
        getSystemService(NotificationManager::class.java).notify(110,notice(text))
        val wasInCall = CallBus.inCall
        CallBus.report(text,true,target != null) // 통화 중일 때만 앱의 다른 기능을 잠금
        if (target != null && !wasInCall) checkPermissions()
      }
      INPUT -> if (epoch == msg.arg1) {
        rate = b.getInt("rate",48000)
        CallBus.send?.invoke("callInput",mapOf(
          "key" to key,"seq" to msg.arg2,"rate" to rate,"phone" to b.getBoolean("phone",false),"mic" to (b.getString("mic") ?: ""),"pcm" to Base64.encodeToString(b.getByteArray("audio"),Base64.NO_WRAP)))
      }
    }
  }

  fun deliver(token: String, seq: Int, audio: ByteArray) {
    main.post {
      if (!ending && token == key) {
        send(OUTPUT,Bundle().apply { putInt("epoch",epoch); putInt("seq",seq); putByteArray("audio",audio) })
        runCatching { hear(audio) } // 듣기용 소리가 실패해도 통화 변환에는 영향 없음
      }
    }
  }

  private fun finish(text: String = "꺼짐") {
    if (ending) return
    ending = true
    main.removeCallbacksAndMessages(null)
    runCatching { popup.hide() }
    runCatching { ear?.release() }; ear = null
    if (remote != null) send(STOP,Bundle())
    runCatching { Shizuku.unbindUserService(args,this,true) }
    if (boundGuard) runCatching { Shizuku.unbindUserService(guardArgs,guardConnection,true) }
    if (CallBus.current === this) CallBus.current = null
    runCatching {
      CallBus.send?.invoke("callReset",mapOf("key" to ""))
      CallBus.report(text,false)
    }
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }
  override fun onDestroy() { finish(); super.onDestroy() }
}
