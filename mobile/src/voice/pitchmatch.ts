/** TTS 목소리 높이를 내 평소 목소리 높이에 맞추는 반음 수 (±12로 제한) */
export function pitchMatchSemitones(sourceHz: number, myHz: number): number {
  if (!(sourceHz > 0) || !(myHz > 0)) return 0;
  return Math.max(-12, Math.min(12, Math.round(12 * Math.log2(myHz / sourceHz))));
}
