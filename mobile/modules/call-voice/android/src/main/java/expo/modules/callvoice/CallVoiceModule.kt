package expo.modules.callvoice

import android.content.Intent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues

class CallVoiceModule : Module() {
  private val ctx get() = checkNotNull(appContext.reactContext).applicationContext
  private val emit: (String,Map<String,Any>) -> Unit = { event,data -> sendEvent(event,data) }

  override fun definition() = ModuleDefinition {
    Name("CallVoice")
    Events("callInput","callReset","callStatus")
    OnCreate { CallBus.send = emit }
    OnDestroy {
      if (CallBus.send === emit) {
        CallBus.send = null
        CallBus.current?.stopSelf()
      }
    }
    AsyncFunction("apps") { CallOptions.apps(ctx) }
    Function("selected") { CallOptions.selected(ctx) }
    Function("save") { list: List<String> -> CallOptions.save(ctx,list) }
    Function("state") { mapOf("active" to (CallBus.current != null),"text" to CallBus.status,"inCall" to CallBus.inCall) }
    AsyncFunction("overlay") { CallOptions.overlay(ctx) }.runOnQueue(Queues.MAIN)
    AsyncFunction("start") { btMic: Boolean, monitor: Boolean ->
      check(appContext.currentActivity != null)
      CallOptions.start(ctx,btMic,monitor)
    }.runOnQueue(Queues.MAIN)
    Function("setBtMic") { on: Boolean -> CallBus.current?.setBtMic(on); Unit }
    Function("setMonitor") { on: Boolean -> CallBus.current?.monitor = on; Unit }
    Function("stop") { ctx.stopService(Intent(ctx,CallWatch::class.java)); Unit }
    Function("deliver") { key: String, seq: Int, pcm: String ->
      CallBus.current?.deliver(key,seq,pcm)
      Unit
    }
  }
}
