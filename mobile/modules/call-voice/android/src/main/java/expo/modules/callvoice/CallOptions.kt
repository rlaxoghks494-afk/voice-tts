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

  fun start(c: Context): String {
    val list = ArrayList(selected(c))
    if (list.isEmpty()) return "통화 앱을 선택하세요."
    if (Build.VERSION.SDK_INT < 31) return "안드로이드 12 이상이 필요합니다."
    if (!Settings.canDrawOverlays(c)) return "다른 앱 위에 표시를 허용하세요."
    if (!Shizuku.pingBinder()) return "무선 디버깅으로 Shizuku를 먼저 시작하세요."
    if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
      Shizuku.requestPermission(722)
      return "Shizuku 권한을 허용한 뒤 다시 시작하세요."
    }
    if (Shizuku.getUid() != 2000 || Shizuku.getVersion() < 13) return "무선 디버깅 방식의 Shizuku 13 이상이 필요합니다."
    c.startForegroundService(Intent(c,CallWatch::class.java).putStringArrayListExtra("apps",list))
    return ""
  }
}
