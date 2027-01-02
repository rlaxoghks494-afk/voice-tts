// .onnx 파일(음높이 분석 모델, .pth용 계산 틀)과 시험용 .pth를 앱에 같이 넣을 수 있게 합니다.
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.assetExts.push('onnx', 'pth');

// 시험용 .pth(약 55MB)는 가상 폰 테스트 빌드에만 넣습니다. 일반 APK에서는 빈 모듈로 바꿉니다.
const selftest = process.env.EXPO_PUBLIC_SELFTEST === '1';
const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (!selftest && moduleName.endsWith('fixtures/test.pth')) return { type: 'empty' };
  return (upstream ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
