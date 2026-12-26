package expo.modules.callvoice

import android.content.Context
import android.media.*
import android.os.Build
import android.os.SystemClock
import android.os.IBinder
import java.io.Closeable

/** 기본 전화에서 변환을 허용하는 통화 장치: 수화기, 블루투스 이어폰, 스피커폰.
 *  스피커폰은 상대 목소리가 마이크로 다시 들어올 수 있어, 메아리 제거가 되는 통화용 마이크(VOICE_COMMUNICATION)로 받습니다. */
internal fun phoneVoiceDevice(type: Int?) = type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE ||
  type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
  type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER

internal fun phoneStatus(context: Context) = PhoneCallStatus(context.opPackageName) {
    val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java)
      .invoke(null, Context.TELECOM_SERVICE) as? IBinder
    val api = Class.forName("com.android.internal.telecom.ITelecomService")
    val stub = Class.forName(api.name + "\$Stub")
    binder?.let { stub.getMethod("asInterface", IBinder::class.java).invoke(null, it) }
      ?.let { api to it }
  }

/** 무음으로 검사한 트랙을 그대로 쓴다. 수신 오디오는 열지 않는다. */
internal class PhoneRoute(context: Context, private val audio: AudioManager) : Closeable {
  private val calls = phoneStatus(context)
  private val state = PhoneProbeState()
  private var out: AudioTrack? = null
  private var outputId = -1
  private var earId = -1
  @Volatile private var validUntil = 0L
  fun canWrite(track: AudioTrack) = SystemClock.elapsedRealtime() < validUntil && onPhone(track)

  private var start = 0L
  private var head = 0
  private val zeros = ByteArray(3840)

  private fun checkCall() {
    calls.check(phoneQuery("통화 모드") { audio.mode } == AudioManager.MODE_IN_CALL)
    val ear = audio.communicationDevice
    requirePhone(ear != null && phoneVoiceDevice(ear.type) &&
        (earId == -1 || ear.id == earId), "통화 장치가 바뀌었어요 (수화기·스피커·블루투스)")
    earId = checkNotNull(ear).id
  }

  fun onPhone(track: AudioTrack): Boolean {
    val route = if (Build.VERSION.SDK_INT >= 36) track.routedDevices.singleOrNull() else track.routedDevice
    return route?.type == AudioDeviceInfo.TYPE_TELEPHONY && route.id == outputId
  }

  fun validate(streaming: Boolean) {
    checkCall()
    requirePhone(!audio.isMicrophoneMute, "전화 마이크 음소거")
    if (streaming) requirePhone(onPhone(checkNotNull(out)), "송신 장치 변경")
    validUntil = if (streaming) SystemClock.elapsedRealtime() + 700 else 0L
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
  fun step(): AudioTrack? {
    checkCall()
    try {
      val track = out ?: open()
      val wrote = track.write(zeros,0,state.rate * 2 * 40 / 1000,AudioTrack.WRITE_NON_BLOCKING)
      check(wrote >= 0)
      val current = track.playbackHeadPosition
      val onlyPhone = onPhone(track)
      if (state.observe(wrote,onlyPhone,current != head)) {
        checkCall()
        return track
      }
      head = current
      if (SystemClock.elapsedRealtime() - start < 1800) return null
    } catch (e: PhoneProblem) { throw e }
      catch (_: RuntimeException) { /* 현재 형식을 열지 못하면 다음 형식을 검사한다. */ }
    close()
    requirePhone(state.fallback(), "48·16 kHz 송신 경로 확인 실패")
    return null
  }

  override fun close() {
    validUntil = 0L
    val track = out ?: return
    out = null
    runCatching { track.pause() }
    runCatching { track.flush() }
    track.release()
  }
}
