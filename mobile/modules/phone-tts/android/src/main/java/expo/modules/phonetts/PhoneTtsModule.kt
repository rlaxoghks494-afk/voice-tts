package expo.modules.phonetts

import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class PhoneTtsModule : Module() {
  private var tts: TextToSpeech? = null
  private var ready = false
  /** 마지막으로 읽은 목소리 이름 (기록용) */
  @Volatile private var lastVoice = ""
  /** 한 번 고른 목소리는 계속 씀 */
  private var chosen: android.speech.tts.Voice? = null
  private var chosenFor = ""

  /** 깔린 한국어 목소리 중 인터넷 없이 되는 것을 품질 점수로 골라, 지금 기본 목소리보다 점수가 높을 때만 바꿈 (12-30 하린님) */
  private fun pickVoice(engine: TextToSpeech, locale: Locale) {
    val key = locale.toLanguageTag()
    val keep = chosen
    if (chosenFor == key && keep != null) {
      if (runCatching { engine.setVoice(keep) }.getOrNull() == TextToSpeech.SUCCESS) { lastVoice = keep.name; return }
    }
    val current = runCatching { engine.voice }.getOrNull()
    val best = runCatching { engine.voices }.getOrNull().orEmpty()
      .filter { it.locale.language == locale.language && !it.isNetworkConnectionRequired &&
        !it.features.orEmpty().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) }
      .sortedWith(compareByDescending<android.speech.tts.Voice> { it.quality }.thenBy { it.latency }.thenBy { it.name })
      .firstOrNull()
    chosenFor = key
    if (best != null && current != null && best.quality > current.quality &&
      runCatching { engine.setVoice(best) }.getOrNull() == TextToSpeech.SUCCESS) {
      chosen = best
      lastVoice = "${best.name} q${best.quality} (기본 ${current.name} q${current.quality})"
    } else {
      chosen = current
      lastVoice = current?.let { "${it.name} q${it.quality} (기본 그대로${if (best != null) ", 후보 ${best.name} q${best.quality}" else ""})" } ?: "기본"
    }
  }
  private val waiting = mutableListOf<() -> Unit>()
  private val pending = ConcurrentHashMap<String, Pair<Promise, File>>()

  private val context
    get() = appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "앱 화면을 찾지 못했습니다.", null)

  private fun withTts(fail: (String) -> Unit, block: (TextToSpeech) -> Unit) {
    val current = tts
    if (current != null && ready) { block(current); return }
    synchronized(waiting) { waiting.add { tts?.let(block) } }
    if (current != null) return
    tts = TextToSpeech(context) { status ->
      if (status == TextToSpeech.SUCCESS) {
        ready = true
        tts?.setOnUtteranceProgressListener(listener)
        val run = synchronized(waiting) { waiting.toList().also { waiting.clear() } }
        run.forEach { it() }
      } else {
        synchronized(waiting) { waiting.clear() }
        tts = null
        fail("폰의 TTS 엔진을 시작하지 못했습니다. 설정 > 텍스트 음성 변환을 확인해 주세요.")
      }
    }
  }

  private val listener = object : UtteranceProgressListener() {
    override fun onStart(utteranceId: String) {}
    override fun onDone(utteranceId: String) {
      pending.remove(utteranceId)?.let { (promise, file) -> promise.resolve("file://" + file.absolutePath) }
    }
    @Deprecated("Deprecated in Java")
    override fun onError(utteranceId: String) {
      pending.remove(utteranceId)?.first?.reject(CodedException("ERR_TTS", "TTS 변환에 실패했습니다.", null))
    }
    override fun onError(utteranceId: String, errorCode: Int) {
      pending.remove(utteranceId)?.first?.reject(CodedException("ERR_TTS", "TTS 변환에 실패했습니다 (코드 $errorCode).", null))
    }
  }

  override fun definition() = ModuleDefinition {
    Name("PhoneTts")

    Function("maxInputLength") { TextToSpeech.getMaxSpeechInputLength() }
    Function("voiceName") { lastVoice }

    AsyncFunction("synthesizeToFile") { text: String, language: String, rate: Double, pitch: Double, promise: Promise ->
      val fail = { msg: String -> promise.reject(CodedException("ERR_TTS", msg, null)) }
      withTts(fail) { engine ->
        val locale = Locale.forLanguageTag(language)
        val lang = engine.setLanguage(locale)
        if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
          fail("폰 TTS에 '$language' 음성이 없습니다. 설정에서 한국어 음성 데이터를 받아 주세요.")
          return@withTts
        }
        runCatching { pickVoice(engine, locale) }.onFailure { lastVoice = "기본 (고르기 실패)" }
        engine.setSpeechRate(rate.toFloat())
        engine.setPitch(pitch.toFloat())
        val id = UUID.randomUUID().toString()
        val file = File(context.cacheDir, "tts-$id.wav")
        pending[id] = promise to file
        val result = engine.synthesizeToFile(text, Bundle(), file, id)
        if (result != TextToSpeech.SUCCESS) {
          pending.remove(id)
          fail("TTS 변환을 시작하지 못했습니다.")
        }
      }
    }

    OnDestroy {
      tts?.shutdown()
      tts = null
    }
  }
}
