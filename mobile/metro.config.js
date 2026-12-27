// .onnx 파일(음높이 분석 모델)을 앱에 같이 넣을 수 있게 합니다.
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.assetExts.push('onnx', 'pth');

module.exports = config;
