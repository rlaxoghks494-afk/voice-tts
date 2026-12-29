# ONNX Runtime의 네이티브 코드가 이름으로 찾는 자바 클래스들을 줄이지 않고 남깁니다.
-keep class ai.onnxruntime.** { *; }
-keepclassmembers class ai.onnxruntime.** { *; }
-keep class expo.modules.ortlite.RemoteOrt { *; }
