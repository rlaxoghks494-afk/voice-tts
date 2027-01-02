package expo.modules.callvoice

import android.Manifest
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.telecom.TelecomManager
import rikka.shizuku.Shizuku

internal object CallOptions {
  private fun prefs(c: Context) = c.getSharedPreferences("voice_calls",0)
  fun selected(c: Context) = prefs(c).getStringSet("apps",emptySet()).orEmpty().toList()
  fun save(c: Context, apps: List<String>) = prefs(c).edit().putStringSet("apps",apps.toSet()).apply()

  @Suppress("DEPRECATION")
  fun apps(c: Context): List<Map<String,String>> {
    val pm = c.packageManager
    val dialer = runCatching { c.getSystemService(TelecomManager::class.java)?.defaultDialerPackage }.getOrNull()
    val label = dialer?.let { runCatching { pm.getApplicationLabel(pm.getApplicationInfo(it,0)).toString() }.getOrNull() }
    val query = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    val otherApps = pm.queryIntentActivities(query,0).distinctBy { it.activityInfo.packageName }.mapNotNull {
      val info = it.activityInfo.applicationInfo
      val pkg = info.packageName
      if (pkg == c.packageName || pkg == dialer || info.uid < 10000) return@mapNotNull null
      runCatching {
        val permissions = pm.getPackageInfo(pkg,PackageManager.GET_PERMISSIONS).requestedPermissions
        if (permissions?.contains(Manifest.permission.RECORD_AUDIO) == true && pm.getPackagesForUid(info.uid)?.singleOrNull() == pkg)
          mapOf("pkg" to pkg,"name" to info.loadLabel(pm).toString()) else null
      }.getOrNull()
    }.sortedBy { it["name"] }
    return phoneChoices(label,otherApps)
  }

  fun overlay(c: Context): Boolean {
    if (Settings.canDrawOverlays(c)) return true
    c.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:"+c.packageName))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    return false
  }

  /** 켤 수 없는 이유 (없으면 빈 글자). 묻는 창을 띄우지 않아서 앱이 스스로 켤 때도 씀 */
  fun problem(c: Context): String {
    if (Build.VERSION.SDK_INT < 31) return "안드로이드 12 이상이 필요합니다."
    if (c.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return "마이크 권한이 필요합니다."
    if (!Settings.canDrawOverlays(c)) return "다른 앱 위에 표시를 허용하세요."
    if (!Shizuku.pingBinder()) return "무선 디버깅으로 Shizuku를 먼저 시작하세요."
    if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) return "Shizuku 권한이 필요합니다."
    if (Shizuku.getUid() != 2000 || Shizuku.getVersion() < 13) return "무선 디버깅 방식의 Shizuku 13 이상이 필요합니다."
    return ""
  }

  fun start(c: Context, btMic: Boolean = false, monitor: Boolean = false): String {
    // 통화 앱을 고르지 않아도 됩니다: 기본 전화 + 통화 모드에서 마이크를 연 앱을 자동으로 잡습니다
    val list = arrayListOf(PHONE, AUTO)
    if (Build.VERSION.SDK_INT < 31) return "안드로이드 12 이상이 필요합니다."
    if (!Settings.canDrawOverlays(c)) return "다른 앱 위에 표시를 허용하세요."
    if (!Shizuku.pingBinder()) return "무선 디버깅으로 Shizuku를 먼저 시작하세요."
    if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
      Shizuku.requestPermission(722)
      return "Shizuku 권한을 허용한 뒤 다시 시작하세요."
    }
    if (Shizuku.getUid() != 2000 || Shizuku.getVersion() < 13) return "무선 디버깅 방식의 Shizuku 13 이상이 필요합니다."
    // 배터리 절약 때문에 통화 중 앱이 꺼지지 않게, 처음 한 번 '제한 없음'을 요청합니다 (거절해도 계속 진행)
    val power = c.getSystemService(android.os.PowerManager::class.java)
    if (power != null && !power.isIgnoringBatteryOptimizations(c.packageName) && !prefs(c).getBoolean("askedBattery",false)) {
      prefs(c).edit().putBoolean("askedBattery",true).apply()
      runCatching {
        c.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,Uri.parse("package:"+c.packageName))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
    }
    c.startForegroundService(Intent(c,CallWatch::class.java).putStringArrayListExtra("apps",list).putExtra("btMic",btMic).putExtra("monitor",monitor))
    return ""
  }
}
