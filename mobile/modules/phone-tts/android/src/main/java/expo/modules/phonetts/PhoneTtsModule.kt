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

    AsyncFunction("synthesizeToFile") { text: String, language: String, rate: Double, pitch: Double, promise: Promise ->
      val fail = { msg: String -> promise.reject(CodedException("ERR_TTS", msg, null)) }
      withTts(fail) { engine ->
        val locale = Locale.forLanguageTag(language)
        val lang = engine.setLanguage(locale)
        if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
          fail("폰 TTS에 '$language' 음성이 없습니다. 설정에서 한국어 음성 데이터를 받아 주세요.")
          return@withTts
        }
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
