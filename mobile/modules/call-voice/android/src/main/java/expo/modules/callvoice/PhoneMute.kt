package expo.modules.callvoice

/** 이 세션이 직접 바꾼 송신 설정만 되돌린다. 삼성 통역 등 다른 기능의 설정은 덮어쓰지 않는다. */
internal class PhoneMute(private val read: () -> Int, private val set: (Int) -> Unit) {
  var owned = false
    private set
  private var deadline = 0L

  fun arm(now: Long) {
    requirePhone(!owned && read() == 0, "다른 송신 제어 사용 중")
    owned = true
    try {
      set(1)
      verify()
      deadline = now + 2500
    } catch (e: Throwable) {
      restore()
      throw e
    }
  }

  fun verify() = requirePhone(owned && read() == 1, "원음 차단 설정 확인 실패")

  fun expired(now: Long) = owned && now >= deadline

  fun renew(now: Long) {
    requirePhone(!expired(now), "송신 제어 응답 지연")
    verify()
    deadline = now + 2500
  }

  fun restore() {
    if (!owned) return
    when (read()) {
      0 -> owned = false
      1 -> {
        set(0)
        requirePhone(read() == 0, "송신 설정 복구 실패")
        owned = false
      }
      else -> {
        owned = false
        throw PhoneProblem("다른 송신 설정이 감지되었습니다")
      }
    }
  }
}
