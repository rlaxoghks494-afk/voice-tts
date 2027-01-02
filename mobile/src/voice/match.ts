export const MODEL_FILES = ['voice.onnx', 'contentvec.onnx', 'index.onnx', 'swift.onnx', 'voice.json'] as const;

/** 드라이브가 이름을 "voice (1).json"처럼 바꿔도 알아보도록 느슨하게 맞춥니다. */
export function matchModelFile(fileName: string): (typeof MODEL_FILES)[number] | null {
  const n = fileName.toLowerCase().trim();
  if (n.endsWith('.json')) return 'voice.json';
  if (!n.endsWith('.onnx')) return null;
  if (n.includes('contentvec')) return 'contentvec.onnx';
  if (n.includes('swift')) return 'swift.onnx';
  if (n.includes('index')) return 'index.onnx';
  if (n.includes('voice')) return 'voice.onnx';
  return null;
}
