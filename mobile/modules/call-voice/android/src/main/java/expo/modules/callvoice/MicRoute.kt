package expo.modules.callvoice

import android.content.Context
import android.media.*
import android.os.Looper
import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import kotlin.concurrent.thread

/** 선택한 앱 하나의 통화 입력에만 연결한다. 상대방 오디오는 열지 않는다. */
internal class MicRoute(private val context: Context, private val audio: AudioManager, private val btMic: Boolean = false) : Closeable {
  private var policy: Any? = null
  private var track: AudioTrack? = null
  private var phone: PhoneRoute? = null
  val rate get() = track?.sampleRate ?: 48000
  private var mic: AudioRecord? = null

  fun usePhoneTrack(out: AudioTrack, current: PhoneRoute) {
    check(current.onPhone(out) && out.sampleRate in listOf(48000,16000))
    phone = current
    track = out
  }
  private var io: Thread? = null
  @Volatile private var paused = false
  private val queue = ArrayBlockingQueue<ByteArray>(3)

  /** uid: 통화 앱. also: 같은 변환음을 함께 넣어 줄 앱(예: 삼성 음성 녹음 → 녹음에도 변환 목소리) */
  fun open(uid: Int, also: Collection<Int> = emptyList()) {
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
      .setSampleRate(48000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()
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
    out.play()
    warmup()
  }

  fun warmup() {
    check(checkNotNull(track).write(ByteArray(1920),0,1920,AudioTrack.WRITE_NON_BLOCKING) >= 0)
  }

  fun connected(input: AudioRecordingConfiguration) =
    track?.routedDevice?.type == AudioDeviceInfo.TYPE_REMOTE_SUBMIX &&
      input.audioDevice?.type == AudioDeviceInfo.TYPE_REMOTE_SUBMIX

  private var micType = AudioDeviceInfo.TYPE_BUILTIN_MIC
  /** 기본은 폰 내장 마이크. 옵션을 켜면 인터넷 통화에서 블루투스 이어폰 마이크를 씁니다 (이어폰마다 음질이 달라서 옵션) */
  private fun inputDevice(): AudioDeviceInfo? {
    val inputs = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
    val bt = if (btMic && phone == null) inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET } else null
    val device = bt ?: inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
    micType = device?.type ?: AudioDeviceInfo.TYPE_BUILTIN_MIC
    return device
  }

  fun capture(samples: (ByteArray) -> Unit, error: () -> Unit) {
    val cellular = phone
    // 인터넷 통화를 스피커로 하면 상대 목소리가 폰 마이크로 다시 들어가 내 목소리로 바뀌어 돌아갑니다(메아리).
    // 그때만 메아리 제거가 붙는 통화용 마이크로 받고, 안 열리면 예전 방식(일반 마이크)으로 돌아갑니다.
    val speaker = cellular == null && audio.communicationDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    fun open(kind: Int): AudioRecord {
      val source = AudioRecord.Builder().setAudioSource(kind)
        .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(maxOf(16000, 2 * AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
        .apply { if (cellular == null) setPrivacySensitive(false) }.build()
      try {
        check(source.setPreferredDevice(checkNotNull(inputDevice())))
        if (speaker && android.media.audiofx.AcousticEchoCanceler.isAvailable())
          runCatching { android.media.audiofx.AcousticEchoCanceler.create(source.audioSessionId)?.enabled = true }
        source.startRecording()
        check(source.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        return source
      } catch (e: Throwable) { source.release(); throw e }
    }
    val source = when {
      cellular != null -> open(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
      speaker -> runCatching { open(MediaRecorder.AudioSource.VOICE_COMMUNICATION) }.getOrElse { open(MediaRecorder.AudioSource.MIC) }
      else -> open(MediaRecorder.AudioSource.MIC)
    }
    mic = source
    val out = checkNotNull(track)
    io = thread(name = "voice-uplink") {
      try {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
        val input = ByteArray(16000)
        val silence = ByteArray(rate / 50)
        var lastCheck = 0L
        var count = 0
        var pending: ByteArray? = null
        var offset = 0
        while (!paused) {
          if (cellular != null && android.os.SystemClock.elapsedRealtime() >= lastCheck) {
            check(cellular.canWrite(out))
            lastCheck = android.os.SystemClock.elapsedRealtime() + 20
          }
          val read = source.read(input, count, minOf(320, input.size - count), AudioRecord.READ_NON_BLOCKING)
          check(read >= 0)
          count += read
          if (count == input.size) {
            val silenced = source.activeRecordingConfiguration?.isClientSilenced
            check(source.routedDevice?.type == micType)
            check(if (cellular == null) silenced != true else silenced == false)
            samples(input.copyOf())
            count = 0
          }
          if (pending == null) pending = queue.poll()
          val block = pending ?: silence
          val wrote = out.write(block, offset, minOf(silence.size,block.size - offset), AudioTrack.WRITE_NON_BLOCKING)
          check(wrote >= 0)
          if (pending != null) {
            offset += wrote
            if (offset == block.size) { offset = 0; pending = null }
          }
          if (read == 0 && wrote == 0) Thread.sleep(3)
        }
      } catch (_: Throwable) { if (!paused) error() }
    }
  }

  fun offer(data: ByteArray) = !paused && data.size == rate && queue.offer(data)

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
    if (phone == null) runCatching { track?.release() }
    policy?.let { AudioManager::class.java.getMethod("unregisterAudioPolicy", it.javaClass).invoke(audio,it) }
    policy = null
  }
}
