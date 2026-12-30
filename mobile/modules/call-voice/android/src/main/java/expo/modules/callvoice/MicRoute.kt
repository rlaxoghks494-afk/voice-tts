package expo.modules.callvoice

import android.content.Context
import android.media.*
import android.os.Looper
import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import kotlin.concurrent.thread

/** 선택한 앱 하나의 통화 입력에만 연결한다. 상대방 오디오는 열지 않는다. */
internal class MicRoute(private val context: Context, private val audio: AudioManager, btMic: Boolean = false, private var cut: Boolean = false) : Closeable {
  // 블루투스 이어폰 마이크 옵션은 통화 중에도 바꿀 수 있음 (12-30 하린님). 인터넷 통화만: 0.5초마다 보고 쓸 마이크가 달라지면 바꿔 엶
  @Volatile private var btMic = btMic
  fun setBtMic(on: Boolean) { btMic = on }
  /** 지금 쓰는 마이크 (통화 기록용): phone / bt */
  @Volatile var micLabel = "phone"
    private set
  // 주변 소리 막기: 폰에 들어 있는 잡음 제거(통화 앱들이 쓰는 것). 옵션을 켰을 때만 켜고, 끄면 소리는 그대로
  private var suppressor: android.media.audiofx.NoiseSuppressor? = null
  fun noiseCut(on: Boolean) { cut = on; runCatching { suppressor?.enabled = on } }

  private var policy: Any? = null
  private var track: AudioTrack? = null
  private var phone: PhoneRoute? = null
  val rate get() = track?.sampleRate ?: 48000
  val onPhone get() = phone != null
  private var mic: AudioRecord? = null

  fun usePhoneTrack(out: AudioTrack, current: PhoneRoute) {
    check(current.onPhone(out) && out.sampleRate in listOf(48000,16000))
    phone = current
    track = out
  }
  private var io: Thread? = null
  @Volatile private var paused = false
  // 밀렸던 조각이 한꺼번에 도착해도 넘치지 않게 6조각(3초)까지 받아 둡니다 (넘치면 '변환 지연'으로 멈췄음)
  // 넉넉히 12개(6초): 밀렸던 조각이 한꺼번에 오면 6개로는 넘쳐서 앞 말소리가 버려졌어요. 늦어진 만큼은 말 사이 조용한 조각을 버려 따라잡음
  private val queue = ArrayBlockingQueue<ByteArray>(12)

  /** uid: 통화 앱. also: 같은 변환음을 함께 넣어 줄 앱(예: 삼성 음성 녹음 → 녹음에도 변환 목소리) */
  /** 가상 마이크 채널 수. 녹음 앱처럼 두 채널(스테레오)로 여는 앱에는 두 채널로 넣음 (12-30 하린님: 녹음 앱에 변환 목소리) */
  var channels = 1
    private set
  /** 대상 앱이 마이크를 연 형식과 경로 (통화 기록 mic=에 붙임, 원인 확인용) */
  @Volatile var targetInfo = ""

  var recorderFeed: RecorderFeed? = null
    private set

  fun open(uid: Int, also: Collection<Int> = emptyList(), stereo: Boolean = false, recorder: Boolean = false) {
    channels = if (stereo) 2 else 1
    val root = "android.media.audiopolicy."
    val rule = Class.forName(root + "AudioMixingRule")
    val mix = Class.forName(root + "AudioMix")
    val type = Class.forName(root + "AudioPolicy")
    val rb = Class.forName(rule.name + "\$Builder")
    val mb = Class.forName(mix.name + "\$Builder")
    val pb = Class.forName(type.name + "\$Builder")
    val rules = rb.getConstructor().newInstance()
    rb.getMethod("setTargetMixRole", Integer.TYPE).invoke(rules, rule.getField("MIX_ROLE_INJECTOR").getInt(null))
    val matchUid = rule.getField("RULE_MATCH_UID").getInt(null)
    rb.getMethod("addMixRule", Integer.TYPE, Any::class.java).invoke(rules, matchUid, uid)
    for (other in also.filter { it != uid }.distinct())
      runCatching { rb.getMethod("addMixRule", Integer.TYPE, Any::class.java).invoke(rules, matchUid, other) }
    val mixer = mb.getConstructor(rule).newInstance(rb.getMethod("build").invoke(rules))
    val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setSampleRate(48000).setChannelMask(if (stereo) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO).build()
    mb.getMethod("setFormat", AudioFormat::class.java).invoke(mixer, format)
    mb.getMethod("setRouteFlags", Integer.TYPE).invoke(mixer, mix.getField("ROUTE_FLAG_LOOP_BACK").getInt(null))
    val channel = mb.getMethod("build").invoke(mixer)
    val builder = pb.getConstructor(Context::class.java).newInstance(context)
    pb.getMethod("setLooper", Looper::class.java).invoke(builder, Looper.myLooper())
    pb.getMethod("addMix", mix).invoke(builder, channel)
    val built = pb.getMethod("build").invoke(builder)
    check(AudioManager::class.java.getMethod("registerAudioPolicy", type).invoke(audio, built) == 0)
    policy = built
    val out = type.getMethod("createAudioTrackSource", mix).invoke(built, channel) as AudioTrack
    track = out
    check(out.state == AudioTrack.STATE_INITIALIZED)
    if (recorder) {
      // 실제 트랙의 채널 수에 맞춰 변환된 모노 PCM을 보낸다.
      channels = out.channelCount.also { check(it in 1..2) }
      recorderFeed = RecorderFeed(out.sampleRate, channels)
    }
    out.play()
    warmup()
  }

  fun warmup() {
    check(checkNotNull(track).write(ByteArray(1920 * channels),0,1920 * channels,AudioTrack.WRITE_NON_BLOCKING) >= 0)
  }

  fun connected(input: AudioRecordingConfiguration) =
    track?.routedDevice?.type == AudioDeviceInfo.TYPE_REMOTE_SUBMIX &&
      input.audioDevice?.type == AudioDeviceInfo.TYPE_REMOTE_SUBMIX

  private var micType = AudioDeviceInfo.TYPE_BUILTIN_MIC
  /** 기본은 폰 내장 마이크. 옵션을 켜면 인터넷 통화에서 블루투스 이어폰 마이크를 씁니다 (이어폰마다 음질이 달라서 옵션) */
  private fun wantedDevice(): AudioDeviceInfo? {
    val inputs = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
    val callOnBt = audio.communicationDevice?.type.let { it == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it == AudioDeviceInfo.TYPE_BLE_HEADSET }
    val bt = if (btMic && (phone == null || callOnBt)) inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET } else null
    return bt ?: inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
  }
  private fun inputDevice(): AudioDeviceInfo? {
    val device = wantedDevice()
    micType = device?.type ?: AudioDeviceInfo.TYPE_BUILTIN_MIC
    micLabel = if (micType == AudioDeviceInfo.TYPE_BUILTIN_MIC) "phone" else "bt"
    return device
  }

  fun capture(samples: (ByteArray) -> Unit, error: (String) -> Unit) {
    val cellular = phone
    // 인터넷 통화를 스피커로 하면 상대 목소리가 폰 마이크로 다시 들어가 내 목소리로 바뀌어 나갑니다.
    // 스피커일 때만 폰의 메아리 제거가 붙는 통화용 마이크로 받아요(기본 전화 스피커폰과 같은 방식, 12-28 사용자 요청).
    // 수화기·이어폰일 때는 예전처럼 일반 마이크. 통화 중 스피커를 켜고 끄면 마이크를 바로 바꿔 엽니다.
    // 통화용 마이크가 안 열리면 일반 마이크로 (그때는 예전처럼 상대 목소리가 섞일 수 있음)
    // 일반 녹음에서 선택된 통신 장치가 스피커여도 스피커폰 통화가 아니다.
    val recorder = recorderFeed
    fun speakerOn() = recorder == null && cellular == null && audio.communicationDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    fun open(kind: Int): AudioRecord {
      val source = AudioRecord.Builder().setAudioSource(kind)
        .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(maxOf(16000, 2 * AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
        .apply { if (cellular == null) setPrivacySensitive(false) }.build()
      try {
        check(source.setPreferredDevice(checkNotNull(inputDevice())))
        if (kind == MediaRecorder.AudioSource.VOICE_COMMUNICATION && cellular == null && android.media.audiofx.AcousticEchoCanceler.isAvailable())
          runCatching { android.media.audiofx.AcousticEchoCanceler.create(source.audioSessionId)?.enabled = true }
        runCatching { suppressor?.release() }
        suppressor = null
        if (android.media.audiofx.NoiseSuppressor.isAvailable()) suppressor = runCatching {
          android.media.audiofx.NoiseSuppressor.create(source.audioSessionId)?.apply { enabled = cut }
        }.getOrNull()
        source.startRecording()
        check(source.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        return source
      } catch (e: Throwable) { source.release(); throw e }
    }
    fun openFor(speaker: Boolean) = when {
      cellular != null -> open(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
      speaker -> runCatching { open(MediaRecorder.AudioSource.VOICE_COMMUNICATION) }.getOrElse { open(MediaRecorder.AudioSource.MIC) }
      else -> open(MediaRecorder.AudioSource.MIC)
    }
    var onSpeaker = speakerOn()
    var source = openFor(onSpeaker)
    mic = source
    val out = checkNotNull(track)
    io = thread(name = "voice-uplink") {
      try {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
        val input = ByteArray(16000)
        val silence = ByteArray(rate / 50 * channels)
        var lastCheck = 0L
        var count = 0
        var pending: ByteArray? = null
        var offset = 0
        // 여유분(지터 버퍼): 변환 조각은 0.3~0.6초 간격으로 들쭉날쭉 도착합니다. 바로 틀면 조금만 늦어도
        // 그 사이에 무음이 끼어 말이 뚝뚝 끊겼어요. 조각 2개(1초)가 모이면 틀기 시작하고,
        // 다 떨어지면 다시 모일 때까지 기다립니다. 다 떨어질 때마다 여유분을 1개씩(최대 4개, 2초) 늘려서
        // 폰이 자주 밀리는 통화일수록 덜 끊기게 합니다. (대신 그만큼 늦게 나감)
        var primed = false
        var need = 2
        // 늘어난 여유분은 되돌립니다: 20초 동안 안 끊기면 1개씩 줄이고(최소 2개),
        // 목표보다 많이 쌓여 있을 때는 조용한 조각(말 사이)만 버려서 늦어진 만큼 따라잡아요. 말소리는 버리지 않음
        var calmSince = android.os.SystemClock.elapsedRealtime()
        var speakerCheck = 0L
        while (!paused) {
          if (cellular == null && android.os.SystemClock.elapsedRealtime() >= speakerCheck) {
            speakerCheck = android.os.SystemClock.elapsedRealtime() + 500
            val now = speakerOn()
            // 블루투스 마이크 옵션을 바꾸거나 이어폰을 연결·해제했으면 마이크만 바꿔 엶. 못 열면 쓰던 마이크 그대로
            val wantType = runCatching { wantedDevice()?.type ?: AudioDeviceInfo.TYPE_BUILTIN_MIC }.getOrDefault(micType)
            if (now == onSpeaker && wantType != micType) {
              val keepType = micType; val keepLabel = micLabel
              val next = runCatching { openFor(now) }.getOrNull()
              if (next != null) {
                val old = source
                source = next
                mic = source
                runCatching { old.stop() }
                old.release()
              } else { micType = keepType; micLabel = keepLabel }
            }
            if (now != onSpeaker) {
              // 스피커를 켜거나 껐어요: 받던 조각은 이어서, 마이크만 바꿔 엽니다
              onSpeaker = now
              val old = source
              source = openFor(now)
              mic = source
              runCatching { old.stop() }
              old.release()
            }
          }
          if (cellular != null && android.os.SystemClock.elapsedRealtime() >= lastCheck) {
            check(cellular.canWrite(out))
            lastCheck = android.os.SystemClock.elapsedRealtime() + 20
          }
          val read = source.read(input, count, minOf(320, input.size - count), AudioRecord.READ_NON_BLOCKING)
          check(read >= 0)
          count += read
          if (count == input.size) {
            val silenced = source.activeRecordingConfiguration?.isClientSilenced
            // 블루투스 이어폰을 끼면 안드로이드가 마이크를 잠깐씩 이어폰 쪽으로 돌리기도 해요. 예전엔 그때마다 '오류'로 보고
            // 변환을 다시 연결해서 끊겼어요. 내 목소리를 받는 마이크(폰·블루투스)면 그대로 이어 가고, 그 밖의 경로만 멈춥니다
            check(source.routedDevice?.type.let { it == micType || it == AudioDeviceInfo.TYPE_BUILTIN_MIC ||
              it == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it == AudioDeviceInfo.TYPE_BLE_HEADSET })
            if (recorder != null && silenced == true) {
              if (!paused) error("안드로이드가 변환용 마이크를 무음 처리 중")
              return@thread
            }
            check(if (cellular == null) silenced != true else silenced == false)
            recorder?.input(input)
            samples(input.copyOf())
            count = 0
          }
          if (pending == null && cellular != null) {
            // 기본 전화는 1.0.5 방식 그대로: 도착한 조각을 바로 보냄 (여유분을 넣은 1.0.6에서 오히려 더 끊겼음)
            pending = queue.poll()
          } else if (pending == null) {
            var start = false
            if (!primed && queue.size >= need) { primed = true; start = true }
            pending = if (primed) queue.poll() else null
            val now = android.os.SystemClock.elapsedRealtime()
            if (pending == null && primed) { primed = false; need = minOf(4, need + 1); calmSince = now }
            if (need > 2 && now - calmSince > 20000) { need--; calmSince = now }
            while (pending != null && !start && queue.size >= need && quiet(pending!!)) pending = queue.poll()
            pending?.let { p ->
              // 끊기는 자리를 자연스럽게: 다시 시작할 때는 20ms 동안 소리를 키우고,
              // 다음 조각이 아직 없으면(곧 끊김) 마지막 20ms를 줄여서 '뚝' 소리 없이 이어지게
              if (start) fade(p, true)
              if (queue.isEmpty()) fade(p, false)
            }
          }
          val block = pending ?: silence
          val available = minOf(silence.size, block.size - offset)
          val nowMs = if (recorder == null) 0L else android.os.SystemClock.elapsedRealtime()
          val size = recorder?.limit(nowMs, available) ?: available
          if (size == 0) {
            if (read == 0) Thread.sleep(2)
            continue
          }
          val wrote = out.write(block, offset, size, AudioTrack.WRITE_NON_BLOCKING)
          check(wrote >= 0)
          recorder?.written(nowMs, pending, offset, wrote)
          if (pending != null) {
            offset += wrote
            if (offset == block.size) { offset = 0; pending = null }
          }
          if (read == 0 && wrote == 0) Thread.sleep(3)
        }
      } catch (_: Throwable) { if (!paused) error("마이크 오류") }
    }
  }

  /** 말이 없는 조용한 조각인지 (약 -45dB 아래) */
  private fun quiet(pcm: ByteArray): Boolean {
    var e = 0.0
    for (i in 0 until pcm.size / 2) {
      val v = ((pcm[2 * i].toInt() and 0xff) or (pcm[2 * i + 1].toInt() shl 8)).toShort().toDouble()
      e += v * v
    }
    return Math.sqrt(e / (pcm.size / 2).coerceAtLeast(1)) < 180.0
  }

  /** 16비트 소리의 앞(fadeIn) 또는 뒤 20ms를 부드럽게 키우거나 줄임 */
  private fun fade(pcm: ByteArray, fadeIn: Boolean) {
    val n = minOf(pcm.size / 2, rate / 50 * channels)
    val total = pcm.size / 2
    for (k in 0 until n) {
      val i = if (fadeIn) k else total - 1 - k
      val g = k.toFloat() / n
      val v = ((pcm[2 * i].toInt() and 0xff) or (pcm[2 * i + 1].toInt() shl 8)).toShort()
      val w = (v * g).toInt()
      pcm[2 * i] = (w and 0xff).toByte(); pcm[2 * i + 1] = (w shr 8).toByte()
    }
  }

  /** 받아 둔 조각이 넘치면 가장 오래된 조각을 버리고 넣는다 (한꺼번에 몰려 와도 변환을 멈추지 않게). */
  fun offer(data: ByteArray): Boolean {
    if (paused || data.size != rate) return false
    val block = if (channels == 1) data else ByteArray(data.size * 2).also { out ->
      for (i in 0 until data.size / 2) {
        out[4 * i] = data[2 * i]; out[4 * i + 1] = data[2 * i + 1]
        out[4 * i + 2] = data[2 * i]; out[4 * i + 3] = data[2 * i + 1]
      }
    }
    while (!queue.offer(block)) queue.poll()
    return true
  }

  /** 변환 실패 시 원음을 자동으로 재개하지 않고 기존 가상 경로를 유지한다. */
  fun silence() {
    if (paused) return
    paused = true
    io?.interrupt()
    runCatching { io?.join(200) }
    runCatching { mic?.stop() }
    runCatching { mic?.release() }
    runCatching { track?.pause(); track?.flush(); if (phone == null) track?.play() }
    queue.clear()
  }

  override fun close() {
    silence()
    runCatching { suppressor?.release() }
    suppressor = null
    if (phone == null) runCatching { track?.release() }
    policy?.let { AudioManager::class.java.getMethod("unregisterAudioPolicy", it.javaClass).invoke(audio,it) }
    policy = null
  }
}
