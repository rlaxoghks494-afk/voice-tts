package expo.modules.callvoice

import android.content.Context
import android.media.*
import android.os.Looper
import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import kotlin.concurrent.thread

/** 선택한 앱 하나의 통화 입력에만 연결한다. 상대방 오디오는 열지 않는다. */
internal class MicRoute(private val context: Context, private val audio: AudioManager) : Closeable {
  private var policy: Any? = null
  private var track: AudioTrack? = null
  private var mic: AudioRecord? = null
  private var io: Thread? = null
  @Volatile private var paused = false
  private val queue = ArrayBlockingQueue<ByteArray>(3)

  fun open(uid: Int) {
    val root = "android.media.audiopolicy."
    val rule = Class.forName(root + "AudioMixingRule")
    val mix = Class.forName(root + "AudioMix")
    val type = Class.forName(root + "AudioPolicy")
    val rb = Class.forName(rule.name + "\$Builder")
    val mb = Class.forName(mix.name + "\$Builder")
    val pb = Class.forName(type.name + "\$Builder")
    val rules = rb.getConstructor().newInstance()
    rb.getMethod("setTargetMixRole", Integer.TYPE).invoke(rules, rule.getField("MIX_ROLE_INJECTOR").getInt(null))
    rb.getMethod("addMixRule", Integer.TYPE, Any::class.java).invoke(rules, rule.getField("RULE_MATCH_UID").getInt(null), uid)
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

  fun capture(samples: (ByteArray) -> Unit, error: () -> Unit) {
    val source = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
      .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
      .setBufferSizeInBytes(maxOf(16000, 2 * AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
      .setPrivacySensitive(false).build()
    mic = source
    val device = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
    check(device != null && source.setPreferredDevice(device))
    source.startRecording()
    check(source.recordingState == AudioRecord.RECORDSTATE_RECORDING)
    val out = checkNotNull(track)
    io = thread(name = "voice-uplink") {
      try {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
        val input = ByteArray(16000)
        val silence = ByteArray(960)
        var count = 0
        var pending: ByteArray? = null
        var offset = 0
        while (!paused) {
          val read = source.read(input, count, minOf(320, input.size - count), AudioRecord.READ_NON_BLOCKING)
          check(read >= 0)
          count += read
          if (count == input.size) {
            check(source.routedDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_MIC && source.activeRecordingConfiguration?.isClientSilenced != true)
            samples(input.copyOf())
            count = 0
          }
          if (pending == null) pending = queue.poll()
          val block = pending ?: silence
          val wrote = out.write(block, offset, minOf(960,block.size - offset), AudioTrack.WRITE_NON_BLOCKING)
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

  fun offer(data: ByteArray) = !paused && data.size == 48000 && queue.offer(data)

  /** 변환 실패 시 원음을 자동으로 재개하지 않고 기존 가상 경로를 유지한다. */
  fun silence() {
    if (paused) return
    paused = true
    io?.interrupt()
    runCatching { io?.join(200) }
    runCatching { mic?.stop() }
    runCatching { mic?.release() }
    runCatching { track?.pause(); track?.flush(); track?.play() }
    queue.clear()
  }

  override fun close() {
    silence()
    runCatching { track?.release() }
    policy?.let { AudioManager::class.java.getMethod("unregisterAudioPolicy", it.javaClass).invoke(audio,it) }
    policy = null
  }
}
