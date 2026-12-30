# 통화 목소리 실험 기능

선택한 통화가 감지되면 **내 목소리**로 시작한다. 통화 도중 **변환 목소리**를 직접 눌러야 마이크 전환을 시도한다. **내 목소리**를 누르면 인터넷 통화의 가상 마이크 또는 기본 전화 송신 제어를 해제한다. 안드로이드가 통화 종료나 새 녹음 세션을 알려 주면 전환 선택을 초기화한다. 원래 목소리가 절대 전달되지 않아야 하는 용도에는 사용하지 않는다.

## 준비와 사용

1. 안드로이드 12 이상에서 이 코드가 포함된 앱을 사용한다. Expo Go와 기존 설치본에는 통화 모듈이 없다.
2. [Shizuku](https://shizuku.rikka.app/guide/setup/) 13 이상을 무선 디버깅으로 시작한다. 앱에서 목소리 모델을 연다.
3. **통화 앱 선택**에서 맨 위의 **기본 전화** 또는 카카오톡이나 LINE 등 원하는 앱을 골라 저장한다. 선택 목록은 기기에 저장한다.
4. **통화 팝업 켜기**를 누른다. 마이크, 알림, 다른 앱 위에 표시와 Shizuku 사용을 허용한다. 설정 화면으로 이동했다면 돌아와 다시 켠다. 대기 중에는 전환용 녹음을 시작하지 않는다.
5. 선택한 앱에서 시험 통화를 한다. 팝업 위쪽을 끌어 위치를 조정한다. 인터넷 통화 변환 모드는 폰 내장 마이크를 사용하므로 상대방 소리가 다시 들어가지 않도록 이어폰 사용을 권한다. 전환용 입력은 기기 안에서 처리하며 통화 파일을 저장하지 않는다.
6. 앱 또는 알림에서 종료할 수 있다. 종료나 오류가 발생하면 상대방에게 원음이 들릴 수 있다.

## 기본 전화 사용 조건과 한계

- 기본 전화 항목은 전화 앱의 패키지명과 관계없이 `@phone`으로 저장한다. 현재 실험 대상은 사용자가 지정한 국내 폴드8 SM-F971N 안드로이드 17이다. 다른 기기는 기존 송신 경로 검사만 지원한다.
- 동의한 상대방과 수화기로 통화한다. 삼성 통화 통역, 음소거, 스피커폰과 블루투스를 끈 상태에서 **변환 목소리**를 누른다. 통화가 긴급 통화이거나 상태가 불확실하면 전환하지 않는다. 전환 전과 경로 확인 중에는 원래 목소리가 전달될 수 있다.
- 48 kHz 또는 16 kHz의 무음을 재생하고 [실제 출력 장치](https://developer.android.com/reference/android/media/AudioRouting#getRoutedDevices())가 전화 송신 장치 하나인지, 재생 위치가 연속 두 번 전진하는지 확인한다. 확인한 트랙을 유지한다. 별도 Shizuku 서비스에서 삼성 송신 설정을 읽고, 초기값이 0인 경우에만 1로 변경하고 재확인한다. 조회나 적용에 실패하면 전환하지 않는다.
- 내장 마이크의 16 kHz 입력을 0.5초 단위로 기기 내 모델로 변환해 같은 트랙에 맞는 속도로 전달한다. 변환 실패 시 녹음과 변환음 송신을 중단한다. 통화 상태와 제어 연결이 유지되는 동안에는 **내 목소리**로 복귀할 때까지 차단 설정을 유지한다. 원음 자체를 변환음 대신 보내는 동작은 없다.
- **내 목소리**, 통화 종료, 수화기 이탈, 서비스 종료 시 원래 상태로 복구를 시도한다. 감시 프로세스는 워커 연결이 끊기거나 2.5초간 응답이 없으면 설정 복구를 시도한다. 이때 상대방에게 원음이 다시 들릴 수 있다. 앱이 통화를 강제로 끊지 않는다. 시스템이 통화 사이 전환을 알리지 않으면 통화 대기나 다른 연결을 구별하지 못할 수 있다.
- **실제 차단이나 상대방 수신은 확인되지 않았다.** 제어값은 상대방이 듣는 소리를 보증하지 않는다. 두 프로세스가 함께 중단되거나 제조사 제어가 실패하면 설정이 남을 수 있다. 소리가 돌아오지 않으면 통화를 종료하고 기기를 다시 시작한다. 원음 노출 또는 무음이 문제가 되는 통화에는 사용하지 않는다.

## 기본 전화 조사와 검증 범위

- [RVC Voice Studio 실험 기록](https://github.com/ys05086/rvc-voice-studio-mobile/blob/1fd3bf56a8ec1923184d49d3e5910702ed641a78/docs/USAGE.md#experimental-cellular-phone-calls)에서 국내 갤럭시 S23+ SM-S916N, 안드로이드 16, 수화기 조건의 변환음 단독 송신을 보고했다. 공개 코드도 해당 모델로 제한되어 있다.
- [SimBridge 사례](https://github.com/ttabouch12/simbridge/issues/9)에서 갤럭시 A05s는 다른 기기에서 보낸 음성을 16 kHz로 전화에 전달했다. 폰 한 대에서 원음을 차단하면서 같은 마이크로 변환할 수 있는지는 별도 검증이 필요하다.
- [Tether 문제 보고](https://github.com/amirwmr/tether/issues/13)와 [프로젝트 문서](https://github.com/amirwmr/tether/blob/main/docs/TROUBLESHOOTING.md)에 퀄컴 갤럭시에서 삼성 통화 설정 또는 리디렉션을 사용한 후 재시작 전까지 통화 소리가 사라지는 문제가 기록돼 있다. 단일 설정이 원인이라고 단정할 수 없다. 초기 검사 버전에서는 두 방식 모두 적용하지 않았다. 아래 실험 버전은 삼성 송신 제어만 제한적으로 사용한다.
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

## 2026년 12월 24일 기본 전화 실험 코드

- [국내 S23+ 참조 코드](https://github.com/ys05086/rvc-voice-studio-mobile/tree/1fd3bf56a8ec1923184d49d3e5910702ed641a78/android/app/src/main/java/dev/virtualmic)의 수화기, 전용 송신 트랙, 삼성 송신 제어와 별도 복구 프로세스 구성을 검토했다. [Tether 사례](https://github.com/amirwmr/tether/blob/main/docs/TROUBLESHOOTING.md)에서 보고한 통화 소리 장애를 고려해 수신 설정과 리디렉션 모드를 변경하지 않는다. 안드로이드 [오디오 입력 공유](https://developer.android.com/media/platform/sharing-audio-input) 정책과 제조사 구현에 따라 마이크가 차단될 수 있다.
- 기존 팝업과 모델 처리 경로에 기본 전화를 연결했다. 시험용 앱 서명, 권한 목록과 버전은 변경하지 않았다. Shizuku의 두 사용자 서비스는 각각 다른 프로세스에서 동작하도록 구성했다.
- 모의 검사에서 제어 충돌, 변경 직후 예외, 읽기값 불일치, 감시 시간 만료, 복구 재시도와 긴급 통화 중단을 검사했다. 호스트에서 250회 모델로 합성 시험음 세 조각씩을 변환해 48 kHz는 조각당 48,000바이트, 16 kHz는 16,000바이트이고 모두 0이 아닌 출력이 있음을 확인했다.
- 실기기에서 삼성 비공개 API 접근, 실제 원음 차단, 상대방 수신과 복구는 확인하지 못했다. 이전 APK에는 이 변경이 포함되지 않는다.
- 최종 코드에서 통화 모듈 배포용 Kotlin 컴파일과 독립 Kotlin 시험, 타입 검사 및 자동 시험 48개를 통과했다. 린트 오류 0개, 기존 경고 14개다. APK는 새로 빌드하지 않았다.

## 2026년 12월 24일 동작 근거 재검토

검토 대상은 `ecc82c3`이다. 이번에는 기기 동작과 소프트웨어 검사를 분리해 확인했다.

- [삼성 국내 사양](https://www.samsung.com/sec/business/smartphones/galaxy-z-fold8-f971/SM-F971NZKPKOO/)에서 갤럭시 Z 폴드8은 퀄컴 스냅드래곤 기종이다. [RVC 공개 사용 기록](https://github.com/ys05086/rvc-voice-studio-mobile/blob/main/docs/USAGE.md#experimental-cellular-phone-calls)은 안드로이드 16의 SM-S916N 수화기에 한정된다. 국내 SM-F971N과 안드로이드 17에서 같은 마이크로 원음을 차단하면서 변환음만 전송한 공개 시험은 찾지 못했다.
- [Tether A54 시험](https://amirwmr.github.io/tether/devices/galaxy-a54.html)은 안드로이드 17 엑시노스 기기에서 다른 기기 음성을 전송한 사례다. [퀄컴 계열 장애 기록](https://github.com/amirwmr/tether/blob/main/docs/TROUBLESHOOTING.md)은 삼성 제어 또는 통화 리디렉션 사용 뒤 재시작 전까지 무음이 된 경우를 포함한다. 송신 제어 하나가 원인이라고 단정할 수 없다.
- [안드로이드 입력 정책](https://developer.android.com/media/platform/sharing-audio-input)과 [녹음 차단 상태](https://developer.android.com/reference/android/media/AudioRecordingConfiguration#isClientSilenced())를 대조했다. 전화 출력 경로와 앱 녹음 상태가 정상이어도 상대방이 들은 소리가 무엇인지 확정할 수 없다. 현재 송신 시도 문구는 변환 결과가 대기열에 들어갈 때 표시된다.
- 참조 앱은 오류 시 통화 종료를 시도한다. 이 앱은 통화를 끊지 않는다. 일반 변환 오류 시 송신 차단을 유지하도록 구현했지만 수화기 이탈, 통화 상태 조회 실패, 워커 연결 해제 또는 2.5초 감시 기한 만료 시 설정 복구를 시도하므로 연결 중 원래 목소리가 다시 들릴 수 있다. 원음 비공개가 필수인 통화에는 사용하지 않는다.
- 통화와 스피커 자동 시험 11개, Kotlin 모의 상태 시험과 녹음·재생 모의 시험을 다시 실행해 통과했다. 실기기 인증이나 실제 통화 성공의 증거로 보지 않는다.

## 2026년 12월 24일 기본 전화 개선안 검토

적용 전 제안이다. 사용자가 선택한 통화를 자동으로 종료하지 않으며 스마트폰에서 실제 시험하지 않았다.

1. 원음이 들릴 수 있는 전환 준비 시간을 먼저 표시한다. 동의한 시험 통화에서 내장 마이크가 실제 신호를 받는지, 변환음이 만들어지는지, 상대방이 그 소리를 듣는지, 원음만 차단되는지 각각 확인한다. 녹음된 상대방 음성이나 전화번호는 수집하지 않는다. [Tether의 송신 시험](https://amirwmr.github.io/tether/TROUBLESHOOTING.html)도 음소거 전후의 송신을 별도로 검사한다. 두 기기를 쓰는 그 프로젝트와 달리 이 앱은 같은 휴대폰의 마이크가 계속 필요하다. 전역 마이크 음소거를 바로 적용하면 안 된다.
2. `VoiceWorker`와 `MicRoute`에서 대기열 입력, 변환 데이터 실제 쓰기, 재생 위치 전진을 구분한다. 무음을 채워 넣은 양과 [AudioTrack 버퍼 부족 횟수](https://developer.android.com/reference/android/media/AudioTrack#getUnderrunCount())를 별도로 확인해야 한다. 무음을 정상적으로 썼을 때에는 버퍼 부족 횟수가 늘지 않아도 음성이 끊길 수 있다. 이 지표만으로 상대방 수신을 단정하지 않는다.
3. [참조 구현](https://github.com/ys05086/rvc-voice-studio-mobile/blob/main/docs/USAGE.md#experimental-cellular-phone-calls)은 오류 시 원음을 복구하기 전에 전화를 끊는다. 이 앱의 요구사항에는 자동 종료가 없다. 통화가 정상적으로 확인되고 제어가 살아 있는 동안에는 변환 오류 후 자동 원음 복귀를 피하고 명시적 복귀를 유지한다. 수화기 변경, 서비스 중단과 긴급 통화 등 보호 해제가 필요한 경우에는 원음이 다시 들릴 수 있음을 구별해 안내한다. 절대 차단을 보장할 수 없다.

## 2026년 12월 24일 폴드8 시험용 APK 빌드

- d622eca 기준 arm64-v8a 릴리스 빌드 성공. 타입 검사, 자동 시험 48개와 통화 상태 모의 시험을 통과했다. 린트 오류 0개, 경고 14개.
- 기존 APK와 패키지명, 버전, 권한 및 서명 인증서가 일치한다. APK v2 서명과 정렬을 검사했다. 전달용 파일과 빌드 원본이 바이트 단위로 일치한다.
- 기본 전화 전환과 스피커 재생 중 녹음 일시 정지·재개 코드를 확인했다. 추가 에코 필터와 ±1.5dB 음량 보정은 비교 시험에만 사용했다. 실기기 송신, 원음 차단, 에코 및 떨림 개선 효과는 확인하지 못했다.
- voice-fold8-call.apk 51,826,721바이트. SHA-256 `9d3499160e7be05b5a0dc164d17ec32e62faa1e6ec991eded115b7d78dfff8ac`

## 2026년 12월 24일 기본 전화 녹음과 상대방 수신 비교

- [삼성전자서비스 안내](https://www.samsungsvc.co.kr/solution/38162?sns=Y)는 기본 전화의 양방향 녹음을 설명한다. 송신 제어 전후 어느 단계의 소리를 녹음하는지는 이 안내로 확인할 수 없다.
- [Tether의 Galaxy A54 실통화 기록](https://amirwmr.github.io/tether/devices/galaxy-a54.html)은 안드로이드 17에서 같은 삼성 송신 제어 키를 사용했다. 상대방에게 주입 음성이 전달됐지만 단말의 `VOICE_UPLINK` 검사에서는 통화에 따라 주입 음성이 검출되지 않았다. 이 검사는 삼성 기본 전화의 저장 파일을 비교하지 않았다. 엑시노스 기기와 외부 입력을 쓴 시험이므로 폴드8에서 내장 마이크로 변환음을 보낸 결과로 해석할 수 없다.
- SM-F971N에서 기본 전화 녹음에 원음만 남고 상대방에게 변환음만 도달한 동시 비교 자료는 확인하지 못했다. 앱은 전환 전 내 목소리로 시작하므로 전환 완료를 기다린 뒤 같은 문장을 내 목소리, 변환 목소리, 내 목소리 순으로 비교한다. 수화기로 시험하고 상대방 동의를 받아 상대편에서 원음만, 변환음만, 두 음성 혼합, 무음을 구별한다. 원음 노출이 문제가 되는 통화에는 사용하지 않는다. 이 항목은 시험 절차이며 실기기 검증 결과가 아니다.

## 2026-12-30 손잡이 위치와 입력 응답 없음

- 1bb495e 기준으로 보조 Activity가 자기 창 폭으로 중앙을 계산했다. 따라서 중앙에 있는 창을 옮겨졌다고 판단하고 왼쪽에 있는 창을 정상으로 볼 수 있었다. 시작 위치와 검사 목표는 최대 창 영역으로 계산하고, 실제 위치만 현재 창에서 읽는다. 통화 기록의 `x`와 `target`은 실제 중심과 목표 중심이다.
- 같은 목표에서 계속 벗어나면 한 번만 재정렬한다. 창을 닫는 동안 통화 상태가 갱신돼도 이전 창의 종료와 800ms 대기를 마친 뒤 다음 창을 연다. 기존 높이 비율 105/110과 1회 높이 보정은 유지했다.
- 기기 기록에 입력 대상 창이 없는 ANR이 있었다. 보조 Activity에서 키 포커스 차단을 없애고 터치 통과는 유지했다. 마이크 오버레이는 별도 프로세스에서 기존 설정을 쓴다. 당시 포커스 대상 Activity는 미확인이다.
- [Android 창 영역](https://developer.android.com/reference/android/view/WindowManager#getMaximumWindowMetrics())과 [입력 포커스 ANR](https://developer.android.com/topic/performance/anrs/diagnose-and-fix-anrs#no-focused-window)을 참고했다.
- API 37 기준 통화 모듈 Kotlin 독립 컴파일, KeeperPlacementTest, CallGateTest, 타입 검사 통과. Node 24.24.0 기본 검사 75 통과, 16kHz 비교 2 실패, FCPE 2 생략. 16,000바이트의 데이터 외에 공유 버퍼까지 비교하는 테스트를 확인했다. 버퍼 풀을 8,192바이트로 설정한 추가 검사에서 77 통과, 2 생략. 기존 린트 오류 6개와 경고 61개는 전후 동일하다. 음성 처리와 비교 기준은 변경하지 않았다.
- 폴드8 실기에서는 커버와 펼친 화면에서 중앙 유지, 통화 중 볼륨 키와 뒤로 가기, 키보드와 마이크 버튼, 통화 종료 후 창 해제 및 ANR 재발 여부를 확인해야 한다. APK는 만들지 않았다.

## 삼성 음성 녹음에서 변환 선택 후 무음

- 내 목소리로는 녹음되고 변환을 선택하면 소리가 들어가지 않는다는 보고다. 실제 기기의 입력 상태와 녹음 파일은 확인하지 못했다.
- 삼성 음성 녹음(`com.sec.android.app.voicenote`)이 단독 대상이고 연결 시 일반 모드일 때만 적용한다. 통신 장치가 스피커여도 일반 마이크로 열고, 변환된 PCM을 실제 출력 트랙의 채널 수에 맞춘다. [참조 구현](https://github.com/ys05086/rvc-voice-studio-mobile/tree/1fd3bf56a8ec1923184d49d3e5910702ed641a78/android/app/src/main/java/dev/virtualmic)처럼 출력이 실시간보다 20ms 넘게 앞서지 않게 한다. 기기에서 실제로 과속 출력이 발생했는지는 미확인이다.
- 대기열에 넣은 시점에는 성공을 표시하지 않는다. 기존 기록의 `recIn=1`은 입력에서, `recOut=1`은 출력 트랙이 받은 변환 데이터에서 0이 아닌 바이트가 한 번 이상 확인됐다는 뜻이다. 잡음도 포함될 수 있다. `stalled=1`이면 트랙에서 2초 이상 쓰기가 진행되지 않았다. `sil=1`이면 안드로이드가 녹음 앱의 입력 중 하나 이상을 무음 처리하고 있다. [입력 공유 정책](https://developer.android.com/media/platform/sharing-audio-input)과 [출력 쓰기](https://developer.android.com/reference/android/media/AudioTrack) 참고.
- API 37 통화 모듈 Kotlin 독립 컴파일, RecorderFeedTest, KeeperPlacementTest, CallGateTest, 타입 검사, callPipe 테스트 7개 통과. 기존 린트 결과와 동일하다. 녹음 앱 파일에 실제로 담겼는지는 별도 재생 검사가 필요하다. 폴드8에서 원음과 변환을 각각 녹음해 재생하고 변환 중 앱 하단 버전을 길게 눌러 얻은 기록에서 같은 시각의 mic, sil, recIn, recOut, stalled를 대조한다.
