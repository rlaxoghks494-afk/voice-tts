// 앱이 그냥 꺼지는 대신, 무슨 오류인지 화면에 보여 줍니다.
import { Component, ReactNode } from 'react';
import { ScrollView, Text } from 'react-native';

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 64 }}>
        <Text style={{ fontSize: 20, fontWeight: '700', marginBottom: 12 }}>앱에 오류가 생겼어요</Text>
        <Text selectable style={{ fontSize: 13, color: '#444' }}>{`${error.name}: ${error.message}\n\n${error.stack ?? ''}`}</Text>
      </ScrollView>
    );
  }
}
