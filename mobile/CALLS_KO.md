# 통화 목소리 실험 기능

선택한 통화가 감지되면 **내 목소리**로 시작한다. 인터넷 통화 도중 **변환 목소리**를 직접 눌러야 마이크 전환을 시도한다. **내 목소리**를 누르면 앱이 만든 가상 마이크 경로를 해제한다. 안드로이드가 통화 종료나 새 녹음 세션을 알려 주면 전환 선택을 초기화한다. 원래 목소리가 절대 전달되지 않아야 하는 용도에는 사용하지 않는다.

## 준비와 사용

1. 안드로이드 12 이상에서 이 코드가 포함된 앱을 사용한다. Expo Go와 기존 설치본에는 통화 모듈이 없다.
2. [Shizuku](https://shizuku.rikka.app/guide/setup/) 13 이상을 무선 디버깅으로 시작한다. 앱에서 목소리 모델을 연다.
3. **통화 앱 선택**에서 맨 위의 **기본 전화** 또는 카카오톡이나 LINE 등 원하는 앱을 골라 저장한다. 선택 목록은 기기에 저장한다.
4. **통화 팝업 켜기**를 누른다. 마이크, 알림, 다른 앱 위에 표시와 Shizuku 사용을 허용한다. 설정 화면으로 이동했다면 돌아와 다시 켠다. 대기 중에는 전환용 녹음을 시작하지 않는다.
5. 선택한 앱에서 시험 통화를 한다. 팝업 위쪽을 끌어 위치를 조정한다. 인터넷 통화 변환 모드는 폰 내장 마이크를 사용하므로 상대방 소리가 다시 들어가지 않도록 이어폰 사용을 권한다. 전환용 입력은 기기 안에서 처리하며 통화 파일을 저장하지 않는다.
6. 앱 또는 알림에서 종료할 수 있다. 종료나 오류가 발생하면 상대방에게 원음이 들릴 수 있다.

## 기본 전화에서 확인할 수 있는 것

기본 전화는 전화 앱의 패키지명 대신 `@phone`으로 저장한다. 이전에는 기본 전화 앱을 패키지 목록에서 제외하고 팝업 시작 시에도 `@phone`을 걸러냈다. 지금은 전화 앱 이름을 조회할 수 없어도 기본 전화 항목이 표시된다. 기존 인터넷 통화 앱 선택은 유지한다.

1. 통신사 전화에서 **내 목소리**로 시작한다. 통화 모드가 바뀌면 검사를 종료한다. 상태가 계속 같으면 통화 대기나 두 통화 사이 전환을 구분할 수 없다.
2. 상대방의 동의를 받은 시험 통화에서 수화기를 사용하고 **송신 경로 검사**를 누른다. 긴급 통화이거나 일반 통화 여부를 확인할 수 없으면 검사를 중단한다. 검사 중에도 내 목소리가 상대방에게 들릴 수 있다. **내 목소리**를 누르면 검사를 취소한다.
3. 먼저 48 kHz로 무음을 재생하고 출력 경로를 확인하지 못하면 16 kHz로 다시 시도한다. 각 형식에서 약 1.8초 동안 검사한다. 안드로이드 16 이상은 [실제 출력 장치 목록](https://developer.android.com/reference/android/media/AudioRouting#getRoutedDevices())에 지정한 전화 송신 장치 하나만 있어야 한다. 무음 쓰기와 재생 위치 변화도 연속 두 번 확인한다.
4. **전화 송신 경로 확인**은 기기가 보고한 경로를 뜻한다. 상대방에게 소리가 도착하거나 원음이 사라졌다는 뜻은 아니다. 검사기는 녹음이나 음성 변환을 시작하지 않으며 전화 음소거, 통화 모드, 삼성 음성 설정을 변경하지 않는다.

## 기본 전화 조사와 검증 범위

- [RVC Voice Studio 실험 기록](https://github.com/ys05086/rvc-voice-studio-mobile/blob/1fd3bf56a8ec1923184d49d3e5910702ed641a78/docs/USAGE.md#experimental-cellular-phone-calls)에서 국내 갤럭시 S23+ SM-S916N, 안드로이드 16, 수화기 조건의 변환음 단독 송신을 보고했다. 공개 코드도 해당 모델로 제한되어 있다.
- [SimBridge 사례](https://github.com/ttabouch12/simbridge/issues/9)에서 갤럭시 A05s는 다른 기기에서 보낸 음성을 16 kHz로 전화에 전달했다. 폰 한 대에서 원음을 차단하면서 같은 마이크로 변환할 수 있는지는 별도 검증이 필요하다.
- [Tether 문제 보고](https://github.com/amirwmr/tether/issues/13)와 [프로젝트 문서](https://github.com/amirwmr/tether/blob/main/docs/TROUBLESHOOTING.md)에 퀄컴 갤럭시에서 삼성 통화 설정 또는 리디렉션을 사용한 후 재시작 전까지 통화 소리가 사라지는 문제가 기록돼 있다. 단일 설정이 원인이라고 단정할 수 없다. 두 방식 모두 적용하지 않았다.
- 폴드8 SM-F971N, 안드로이드 17에서 동일한 방식의 원음 차단과 변환음 전달을 입증하는 공개 실기기 사례를 찾지 못했다. 이 앱도 폴드8에서 테스트하지 않았다.
- 이번 변경은 `:call-voice:compileReleaseKotlin`, 독립 Kotlin 상태 검사, 타입 검사와 자동 시험 33개를 통과했다. 린트 오류 0개, 기존 경고 14개다. 아래에 기록된 이전 APK에는 기본 전화 변경이 없다.

## 인터넷 통화 감지와 한계

- 선택한 패키지와 사용자 ID가 일치하고 안드로이드가 인터넷 통화 모드에서 해당 앱의 마이크 사용만 보고할 때 팝업을 띄운다. 실제 통화 연결 정보는 읽지 않는다. 앱이 마이크를 일찍 열거나 잠시 닫는 경우 표시 시점이 달라질 수 있다. 같은 앱에서 세션을 계속 재사용하고 중간 종료가 관찰되지 않으면 새 통화를 구분할 수 없다.
- 안드로이드의 일반 녹음 권한만으로 통화 입력을 교체할 수 없다. Shizuku의 승인된 셸 프로세스가 선택한 사용자 ID 하나에 대해 오디오 정책을 등록한다. 시스템에서 가상 입력과 출력의 연결을 모두 확인한 뒤 변환용 내장 마이크를 연다. 기기 정책에 따라 이 단계에서 중단될 수 있다.
- 입력 16kHz, 0.5초 단위로 처리한다. 첫 조각의 겹침 구간은 40ms 무음으로 채운다. 모델 연산, 시스템 버퍼 및 통신 지연이 추가된다. 변환 오류가 나면 변환기에 들어온 원본을 출력으로 복사하지 않는다. 시스템 경로 전환 실패, 연결 해제, 앱 종료 시 원음이 나갈 수 있다. 화면 상태만으로 상대방 수신 여부를 알 수 없다.
- 폴드8 SM-F971N 및 안드로이드 17의 보이스톡·LINE 송신, 원음 차단, 실제 지연은 미검증이다. 기본 전화에서 목소리를 바꾸거나 원음을 차단하는 기능은 제공하지 않는다. 상대방과 시험 통화하며 첫 음성, 변환 전후의 원음 혼입, 재통화, 폰 접기·펼치기, 음소거, 종료 후 마이크 복귀를 각각 확인해야 한다.

## 구현 근거와 검사

- [안드로이드 오디오 입력 공유](https://developer.android.com/media/platform/sharing-audio-input), [마이크 포그라운드 서비스](https://developer.android.com/develop/background-work/services/fgs/service-types#microphone), [Shizuku API](https://github.com/RikkaApps/Shizuku-API).
- [가상 마이크 공개 구현](https://github.com/ys05086/rvc-voice-studio-mobile/tree/1fd3bf56a8ec1923184d49d3e5910702ed641a78/android/app/src/main/java/dev/virtualmic)의 앱별 오디오 정책과 마이크 선택 방식을 검토했다. 참고 구현의 라이선스는 [REFERENCE-LICENSE](modules/call-voice/REFERENCE-LICENSE)에 있다.
- 앱 선택 및 통화 상태는 `test/CallGateTest.kt`, 변환 길이와 실패·지연 결과 처리는 `test/callPipe.test.ts`에서 검사한다. `npm run typecheck` 및 `npm test`를 mobile 폴더에서 실행한다.
- 호스트 시험에서 250회 모델과 합성 신호로 0.5초 조각 세 개를 처리해 각 48,000바이트의 48kHz 모노 출력과 0이 아닌 값을 확인했다. 음질·닮음도 평가는 수행하지 않았다.
- 첫 통합 Gradle 검사는 NDK 27.1.12297006 미설치와 라이선스 승인 단계에서 중단됐다. 이후 아래와 같이 빌드 환경을 구성해 다시 검사했다.
- 추가 검사에서 독립 Kotlin 컴파일은 API 37과 Shizuku 13.1.5로 Expo 연결 파일을 제외하고 통과했다. 같은 앱이 새 녹음 세션을 열 때 초기화하는 경우도 통과했다. Expo 자동 연결 목록과 안드로이드용 자바스크립트 번들에 통화 모듈이 포함된 것을 확인했다. 타입 검사와 자동 시험 33개가 통과했고 린트는 오류 0개, 기존 경고 14개였다.
- NDK를 요구하는 앱을 뺀 임시 Gradle 프로젝트에서도 SDK 플랫폼 37.0 설치 승인 문제로 Expo 연결 파일을 포함한 컴파일을 완료하지 못했다. 개발 환경의 라이선스에 대신 동의하지 않았다.

## 이전 인터넷 통화용 APK 빌드 결과

- 소스 커밋 `406ba8f3d571b08cd5f641e2b780ff8ca542a494`에서 Expo 사전 빌드와 Gradle 9.4.1의 `:app:assembleRelease -PreactNativeArchitectures=arm64-v8a`를 실행했다. JDK 17, Android SDK 37.0, NDK 27.1.12297006 및 CMake 3.22.1을 사용했다.
- SDK 플랫폼의 버전과 설치 경로를 공식 배포본과 맞췄다. Google 저장소 연결이 끊겼던 Kotlin 빌드 도구 2.2.10은 Maven Central에서 같은 버전으로 받았다. 전체 컴파일과 배포용 린트 검사, R8 최적화가 완료됐다.
- 기존 배포본과 패키지명 `com.voicetts.app`, 버전 1.0.0(1), Expo 기본 디버그 서명 인증서가 일치한다. APK 서명 v2, ZIP 무결성, 16KB 정렬, 통화 서비스와 변환 코드, ONNX 실행 라이브러리 포함 여부를 확인했다.
- APK는 51,794,001바이트다. SHA-256은 `414886ac8090d663b42cda5602d33c2b2afc7e042e01b6d5e0e0d27780b7c923`이다. 개인 학습 모델은 별도로 불러온다.
- 실기기 설치, 통화 중 팝업, 상대방에게 들리는 소리와 원음 차단은 미검증이다.

## 2026년 12월 23일 폴드8용 개선 APK

- 소스 커밋 `108167a72de5720b71976ff95bb7653c8928baae`에서 arm64-v8a용 배포 APK를 만들었다. [글 읽기 억양](READING_KO.md), [스피커 긴 문장 처리](SPEAKER_KO.md), 기본 전화 선택과 송신 경로 검사 코드를 포함한다. 기본 전화에서 음성을 변환하거나 원음을 차단하지 않는다.
- 타입 검사, 자동 시험 45개, Gradle 배포 빌드 및 서명 v2, ZIP 무결성, 16KB 정렬 검사를 통과했다. 린트 오류는 0개, 기존 경고는 14개였다. 이전 APK와 패키지명, 버전, 서명 인증서, 요청 권한 목록이 일치한다. APK 안의 자바스크립트 번들과 안드로이드 코드에서 변경 항목도 확인했다.
- 파일 크기는 51,806,405바이트다. SHA-256은 `6e5d82f711c8e0900192b7407303d4ab7b7112cb2bb9f35807043bf116ad0cfa`이다. 폴드8 설치와 실기기 동작은 확인하지 않았다.

## 2026년 12월 23일 기본 전화 상태 확인 수정

- 폴드8의 사용자 화면에서 기본 전화 팝업과 기존의 복합 오류 문구를 확인했다. 통화 모드, 시스템의 통화 감지, 긴급 여부, 조회 예외가 한 문구로 합쳐져 있었다. 어느 검사에서 중지됐는지, 무음 출력이 시작됐는지, 녹음이나 전사가 영향을 줬는지 화면만으로 확정할 수 없다.
- 안드로이드 17의 [ContextWrapper](https://android.googlesource.com/platform/frameworks/base/+/android17-release/core/java/android/content/ContextWrapper.java)는 서비스 조회를 내부 컨텍스트에 위임한다. [ContextImpl](https://android.googlesource.com/platform/frameworks/base/+/android17-release/core/java/android/app/ContextImpl.java)은 패키지 컨텍스트를 만들 때 기존 호출 패키지명을 유지할 수 있다. [TelecomServiceImpl](https://android.googlesource.com/platform/packages/services/Telecomm/+/android17-release/src/com/android/server/telecom/TelecomServiceImpl.java)은 호출 UID와 패키지의 일치 여부 및 권한을 확인한다. 이 과정에서 거부됐을 가능성이 있다.
- [TelecomManager](https://android.googlesource.com/platform/frameworks/base/+/android17-release/telecomm/framework/java/android/telecom/TelecomManager.java)는 서비스가 없거나 원격 오류가 나도 긴급 여부에 false를 반환한다. 이제 [동일한 전화 서비스](https://android.googlesource.com/platform/frameworks/base/+/android17-release/telecomm/framework/java/com/android/internal/telecom/ITelecomService.aidl)에 실행 UID를 확인한 Shizuku 셸의 패키지명으로 통화 상태를 조회하고 매번 긴급 여부를 확인한다. 비공개 인터페이스가 없거나 접근이 거부되거나 응답이 없으면 검사를 중단한다. 팝업은 전화번호와 예외 원문을 표시하지 않는다.
- 통화 모듈의 배포용 Kotlin 컴파일, 모의 전화 서비스 검사, 타입 검사, 자동 시험 45개가 통과했다. 린트 오류 0개, 기존 경고 14개다. 모의 시험에서 권한 거부, 통화 미감지, 진행 중 연결 종료, 빈 응답, 긴급 통화 시 중단을 확인했다. 새 APK는 빌드하지 않았다. 삼성 기기의 인터페이스 접근 여부와 실제 송신 경로는 미확인이다. 기본 전화의 원음 차단과 음성 변환은 구현하지 않았다.
