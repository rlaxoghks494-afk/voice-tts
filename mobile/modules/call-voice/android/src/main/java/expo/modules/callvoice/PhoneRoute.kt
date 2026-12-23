package expo.modules.callvoice

import android.content.Context
import android.media.*
import android.os.Build
import android.os.SystemClock
import android.os.IBinder
import java.io.Closeable

/** 무음만 쓰는 일회성 검사. 마이크, 수신 음성, 음소거 설정에는 접근하지 않는다. */
internal class PhoneRoute(context: Context, private val audio: AudioManager) : Closeable {
  // VoiceWorker에서 UID를 확인한 셸의 패키지명을 전달한다. TelecomManager는
  // 서비스 단절 시에도 긴급 여부에 false를 반환하므로 서비스의 응답을 직접 확인한다.
  private val calls = PhoneCallStatus(context.opPackageName) {
    val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java)
      .invoke(null, Context.TELECOM_SERVICE) as? IBinder
    val api = Class.forName("com.android.internal.telecom.ITelecomService")
    val stub = Class.forName(api.name + "\$Stub")
    binder?.let { stub.getMethod("asInterface", IBinder::class.java).invoke(null, it) }
      ?.let { api to it }
  }
  private val state = PhoneProbeState()
  private var out: AudioTrack? = null
  private var outputId = -1
  private var earId = -1
  private var start = 0L
  private var head = 0
  private val zeros = ByteArray(3840)

  private fun checkCall() {
    calls.check(phoneQuery("통화 모드") { audio.mode } == AudioManager.MODE_IN_CALL)
    val ear = audio.communicationDevice
    requirePhone(ear != null && ear.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE &&
        (earId == -1 || ear.id == earId), "스피커폰·블루투스를 끄고 수화기를 사용하세요")
    earId = checkNotNull(ear).id
  }

  private fun open(): AudioTrack {
    val device = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      .singleOrNull { it.type == AudioDeviceInfo.TYPE_TELEPHONY && it.isSink }
      ?: throw PhoneProblem("전화 송신 장치를 찾을 수 없음")
    outputId = device.id
    val rate = state.rate
    val usage = if (rate == 48000) AudioAttributes.USAGE_MEDIA else AudioAttributes.USAGE_VOICE_COMMUNICATION
    val track = AudioTrack.Builder().setAudioAttributes(AudioAttributes.Builder()
      .setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
      .setTransferMode(AudioTrack.MODE_STREAM).setBufferSizeInBytes(maxOf(rate * 2 * 80 / 1000,
        AudioTrack.getMinBufferSize(rate,AudioFormat.CHANNEL_OUT_MONO,AudioFormat.ENCODING_PCM_16BIT))).build()
    out = track
    check(track.state == AudioTrack.STATE_INITIALIZED && track.setPreferredDevice(device))
    track.play()
    head = track.playbackHeadPosition
    start = SystemClock.elapsedRealtime()
    return track
  }

  /** 한 번에 한 조각만 검사해 취소와 통화 종료를 처리한다. */
  fun step(): String? {
    checkCall()
    try {
      val track = out ?: open()
      val wrote = track.write(zeros,0,state.rate * 2 * 40 / 1000,AudioTrack.WRITE_NON_BLOCKING)
      check(wrote >= 0)
      val route = if (Build.VERSION.SDK_INT >= 36) track.routedDevices.singleOrNull() else track.routedDevice
      val current = track.playbackHeadPosition
      val onlyPhone = route != null && route.type == AudioDeviceInfo.TYPE_TELEPHONY && route.id == outputId
      if (state.observe(wrote,onlyPhone,current != head)) {
        checkCall()
        return "전화 송신 경로 확인 (${state.rate / 1000} kHz) · 상대방 수신 미확인"
      }
      head = current
      if (SystemClock.elapsedRealtime() - start < 1800) return null
    } catch (e: PhoneProblem) { throw e }
      catch (_: RuntimeException) { /* 현재 형식을 열지 못하면 다음 형식을 검사한다. */ }
    close()
    return if (state.fallback()) null else "48·16 kHz 송신 경로 확인 실패"
  }

  override fun close() {
    val track = out ?: return
    out = null
    runCatching { track.pause() }
    runCatching { track.flush() }
    track.release()
  }
}
