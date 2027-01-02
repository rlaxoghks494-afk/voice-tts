// NPU(DSP)는 APK 안에 든 라이브러리를 바로 읽지 못해서, 설치할 때 폰에 풀어 두게 합니다 (useLegacyPackaging).
const { withGradleProperties } = require('expo/config-plugins');

module.exports = (config) => withGradleProperties(config, (c) => {
  const key = 'expo.useLegacyPackaging';
  c.modResults = c.modResults.filter((p) => !(p.type === 'property' && p.key === key));
  c.modResults.push({ type: 'property', key, value: 'true' });
  return c;
});
