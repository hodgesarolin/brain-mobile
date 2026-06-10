import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  FlatList,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import Markdown from 'react-native-markdown-display';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { colors } from '../theme/colors';
import * as client from '../api/client';
import type { ChatStreamEvent } from '../types/api';

type RouteParams = {
  Chat: {
    sessionId?: string;
    restoreFilename?: string;
    title?: string;
  };
};

type Props = NativeStackScreenProps<RouteParams, 'Chat'>;

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  isStreaming?: boolean;
  tools?: string[];
}

type ChatModelOption = {
  id: client.ChatModelPreference;
  label: string;
  model?: string;
  useLocal?: boolean;
  useCodex?: boolean;
};

const CHAT_MODEL_OPTIONS: ChatModelOption[] = [
  { id: 'claude-opus-4-7', label: 'Opus 4.7', model: 'claude-opus-4-7' },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', model: 'claude-opus-4-6' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', model: 'claude-sonnet-4-6' },
  { id: 'gpt-5.5', label: 'Codex (GPT-5.5)', useCodex: true },
  { id: 'qwen-local', label: 'Qwen local', useLocal: true },
];

export function ChatScreen({ route, navigation }: Props) {
  const { sessionId: initialSessionId, restoreFilename, title } = route.params;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sessionId, setSessionId] = useState<string | undefined>(initialSessionId);
  const [streaming, setStreaming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState<client.ChatModelPreference>('claude-opus-4-7');

  const abortRef = useRef<AbortController | null>(null);
  const flatListRef = useRef<FlatList>(null);
  const msgIdCounter = useRef(0);

  const nextId = () => `msg_${++msgIdCounter.current}`;
  const selectedModel = CHAT_MODEL_OPTIONS.find((option) => option.id === selectedModelId) || CHAT_MODEL_OPTIONS[0];

  useEffect(() => {
    let cancelled = false;
    client.getChatModelPreference().then((saved) => {
      if (!cancelled) setSelectedModelId(saved);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Load existing session or restore from transcript
  useEffect(() => {
    let cancelled = false;

    const loadMessages = async (sid: string) => {
      const data = await client.getSessionMessages(sid);
      if (cancelled) return;
      if (data?.messages) {
        const loaded: ChatMessage[] = data.messages.map((m: any, i: number) => ({
          id: `loaded_${i}`,
          role: m.role,
          content: typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
              : '',
        }));
        setMessages(loaded);
      }
    };

    (async () => {
      setLoading(true);
      try {
        if (restoreFilename) {
          const data = await client.restoreSession(restoreFilename);
          if (cancelled) return;
          const restoredId = data.sessionId;
          setSessionId(restoredId);
          await loadMessages(restoredId);
        } else if (initialSessionId) {
          await loadMessages(initialSessionId);
        }
      } catch (e) {
        if (!cancelled) console.error('Failed to load session:', e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [initialSessionId, restoreFilename]);

  // Update nav title with session info
  useEffect(() => {
    navigation.setOptions({
      title: title || sessionId || 'Chat',
    });
  }, [title, sessionId, navigation]);

  const scrollToEnd = useCallback(() => {
    setTimeout(() => {
      flatListRef.current?.scrollToEnd({ animated: true });
    }, 100);
  }, []);

  const sendMessage = async () => {
    const text = input.trim();
    if (!text || streaming) return;

    const userMsg: ChatMessage = { id: nextId(), role: 'user', content: text };
    const assistantMsg: ChatMessage = { id: nextId(), role: 'assistant', content: '', isStreaming: true, tools: [] };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput('');
    setStreaming(true);
    scrollToEnd();

    const abort = new AbortController();
    abortRef.current = abort;

    try {
      await client.streamChat(
        text,
        sessionId,
        (event: ChatStreamEvent) => {
          switch (event.type) {
            case 'text_delta':
              setMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last.role === 'assistant') {
                  updated[updated.length - 1] = { ...last, content: last.content + (event.delta || '') };
                }
                return updated;
              });
              scrollToEnd();
              break;

            case 'tool_start':
              setMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last.role === 'assistant' && last.tools) {
                  updated[updated.length - 1] = { ...last, tools: [...last.tools, event.name || 'tool'] };
                }
                return updated;
              });
              break;

            case 'done':
              if (event.sessionId) {
                setSessionId(event.sessionId);
              }
              setMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last.role === 'assistant') {
                  updated[updated.length - 1] = {
                    ...last,
                    isStreaming: false,
                    content: (event.text && !last.content) ? event.text : last.content,
                  };
                }
                return updated;
              });
              break;

            case 'turn_complete':
              // Multi-turn: Brain may do another turn
              if (event.text) {
                setMessages((prev) => {
                  const updated = [...prev];
                  const last = updated[updated.length - 1];
                  if (last.role === 'assistant') {
                    updated[updated.length - 1] = { ...last, content: event.text || last.content };
                  }
                  return updated;
                });
              }
              scrollToEnd();
              break;

            case 'error':
              setMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last.role === 'assistant') {
                  updated[updated.length - 1] = {
                    ...last,
                    content: `Error: ${event.message || 'Unknown error'}`,
                    isStreaming: false,
                  };
                }
                return updated;
              });
              break;
          }
        },
        {
          model: selectedModel.model,
          useLocal: selectedModel.useLocal,
          useCodex: selectedModel.useCodex,
          signal: abort.signal,
        },
      );
    } catch (e: any) {
      if (e.name !== 'AbortError') {
        setMessages((prev) => {
          const updated = [...prev];
          const last = updated[updated.length - 1];
          if (last.role === 'assistant') {
            updated[updated.length - 1] = {
              ...last,
              content: `Error: ${e.message}`,
              isStreaming: false,
            };
          }
          return updated;
        });
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
    }
  };

  const handleAbort = async () => {
    // Abort both the local XHR and the server-side query
    abortRef.current?.abort();
    if (sessionId) {
      try {
        await client.abortChat(sessionId);
      } catch {
        // Best-effort
      }
    }
    setStreaming(false);
    setMessages((prev) => {
      const updated = [...prev];
      const last = updated[updated.length - 1];
      if (last?.role === 'assistant' && last.isStreaming) {
        updated[updated.length - 1] = {
          ...last,
          isStreaming: false,
          content: last.content || '[Stopped]',
        };
      }
      return updated;
    });
  };

  // Markdown styles for assistant messages — dark theme
  const mdStyles = useMemo(() => StyleSheet.create({
    body: { color: colors.textPrimary, fontSize: 15, lineHeight: 22 },
    heading1: { color: colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 8, marginTop: 12 },
    heading2: { color: colors.textPrimary, fontSize: 19, fontWeight: '700', marginBottom: 6, marginTop: 10 },
    heading3: { color: colors.textPrimary, fontSize: 17, fontWeight: '600', marginBottom: 4, marginTop: 8 },
    paragraph: { marginBottom: 8, marginTop: 0 },
    strong: { fontWeight: '700', color: colors.textPrimary },
    em: { fontStyle: 'italic' },
    link: { color: colors.accent, textDecorationLine: 'underline' },
    blockquote: {
      borderLeftWidth: 3, borderLeftColor: colors.accent,
      paddingLeft: 12, marginLeft: 0, marginVertical: 6,
      backgroundColor: 'transparent',
    },
    code_inline: {
      backgroundColor: colors.codeBg, color: colors.accent,
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 13, paddingHorizontal: 4, paddingVertical: 1, borderRadius: 3,
    },
    code_block: {
      backgroundColor: colors.codeBg, color: colors.textPrimary,
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 13, padding: 12, borderRadius: 8, marginVertical: 6, overflow: 'hidden',
    },
    fence: {
      backgroundColor: colors.codeBg, color: colors.textPrimary,
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 13, padding: 12, borderRadius: 8, marginVertical: 6, overflow: 'hidden',
    },
    bullet_list: { marginBottom: 6 },
    ordered_list: { marginBottom: 6 },
    list_item: { flexDirection: 'row', marginBottom: 4 },
    table: { borderWidth: 1, borderColor: colors.border, borderRadius: 4, marginVertical: 6 },
    thead: { backgroundColor: colors.bgTertiary },
    th: { padding: 6, borderRightWidth: 1, borderColor: colors.border, fontWeight: '600' },
    td: { padding: 6, borderRightWidth: 1, borderColor: colors.border },
    tr: { borderBottomWidth: 1, borderColor: colors.border },
    hr: { backgroundColor: colors.border, marginVertical: 12 },
  }), []);

  const renderMessage = ({ item }: { item: ChatMessage }) => {
    const isUser = item.role === 'user';
    return (
      <View style={[styles.messageBubble, isUser ? styles.userBubble : styles.assistantBubble]}>
        {!isUser && item.tools && item.tools.length > 0 && (
          <View style={styles.toolBar}>
            {item.tools.map((t, i) => (
              <Text key={i} style={styles.toolBadge}>🔧 {t}</Text>
            ))}
          </View>
        )}
        {isUser ? (
          <Text style={[styles.messageText, styles.userText]} selectable>
            {item.content || (item.isStreaming ? '' : '[empty]')}
          </Text>
        ) : (
          <Markdown style={mdStyles}>
            {item.content || (item.isStreaming ? ' ' : '[empty]')}
          </Markdown>
        )}
        {item.isStreaming && (
          <ActivityIndicator
            size="small"
            color={colors.accent}
            style={styles.streamingIndicator}
          />
        )}
      </View>
    );
  };

  if (loading) {
    return (
      <View style={[styles.container, styles.center]}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={90}
    >
      <FlatList
        ref={flatListRef}
        data={messages}
        keyExtractor={(item) => item.id}
        renderItem={renderMessage}
        contentContainerStyle={styles.messageList}
        onContentSizeChange={scrollToEnd}
        ListEmptyComponent={
          <View style={styles.welcome}>
            <Text style={styles.welcomeEmoji}>🧠</Text>
            <Text style={styles.welcomeTitle}>Brain</Text>
            <Text style={styles.welcomeSubtitle}>Your personal AI assistant with memory</Text>
          </View>
        }
      />

      <View style={styles.modelBar}>
        <Text style={styles.modelBarLabel}>Model</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.modelChips}>
          {CHAT_MODEL_OPTIONS.map((option) => {
            const selected = option.id === selectedModelId;
            return (
              <TouchableOpacity
                key={option.id}
                style={[styles.modelChip, selected && styles.modelChipSelected]}
                disabled={streaming}
                onPress={() => {
                  setSelectedModelId(option.id);
                  client.setChatModelPreference(option.id).catch(() => {});
                }}
              >
                <Text style={[styles.modelChipText, selected && styles.modelChipTextSelected]}>
                  {option.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      <View style={styles.inputArea}>
        <TextInput
          style={styles.input}
          placeholder="Message Brain..."
          placeholderTextColor={colors.textSecondary}
          value={input}
          onChangeText={setInput}
          multiline
          maxLength={10000}
          returnKeyType="default"
          editable={!streaming}
        />
        {streaming ? (
          <TouchableOpacity style={styles.stopButton} onPress={handleAbort}>
            <Text style={styles.stopText}>Stop</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={[styles.sendButton, !input.trim() && styles.sendDisabled]}
            onPress={sendMessage}
            disabled={!input.trim()}
          >
            <Text style={styles.sendText}>Send</Text>
          </TouchableOpacity>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  center: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  messageList: {
    padding: 16,
    paddingBottom: 8,
    flexGrow: 1,
  },
  welcome: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingTop: 120,
  },
  welcomeEmoji: {
    fontSize: 48,
    marginBottom: 12,
  },
  welcomeTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.textPrimary,
    marginBottom: 4,
  },
  welcomeSubtitle: {
    fontSize: 14,
    color: colors.textSecondary,
  },
  messageBubble: {
    maxWidth: '85%',
    borderRadius: 16,
    padding: 12,
    marginBottom: 10,
  },
  userBubble: {
    backgroundColor: colors.userBg,
    alignSelf: 'flex-end',
    borderBottomRightRadius: 4,
  },
  assistantBubble: {
    backgroundColor: colors.assistantBg,
    alignSelf: 'flex-start',
    borderBottomLeftRadius: 4,
    borderWidth: 1,
    borderColor: colors.border,
  },
  messageText: {
    fontSize: 15,
    color: colors.textPrimary,
    lineHeight: 22,
  },
  userText: {
    color: '#fff',
  },
  toolBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginBottom: 8,
  },
  toolBadge: {
    fontSize: 11,
    color: colors.textSecondary,
    backgroundColor: colors.bgPrimary,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    overflow: 'hidden',
  },
  streamingIndicator: {
    marginTop: 8,
    alignSelf: 'flex-start',
  },
  inputArea: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    padding: 12,
    paddingBottom: Platform.OS === 'ios' ? 28 : 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bgSecondary,
    gap: 8,
  },
  modelBar: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bgSecondary,
    paddingHorizontal: 12,
    paddingTop: 10,
  },
  modelBarLabel: {
    color: colors.textSecondary,
    fontSize: 12,
    marginBottom: 8,
  },
  modelChips: {
    gap: 8,
    paddingBottom: 10,
  },
  modelChip: {
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bgPrimary,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  modelChipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.bgTertiary,
  },
  modelChipText: {
    color: colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  modelChipTextSelected: {
    color: colors.accent,
  },
  input: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 10,
    color: colors.textPrimary,
    fontSize: 15,
    maxHeight: 120,
    minHeight: 42,
  },
  sendButton: {
    backgroundColor: colors.accent,
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  sendDisabled: {
    opacity: 0.4,
  },
  sendText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 15,
  },
  stopButton: {
    backgroundColor: colors.error,
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  stopText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 15,
  },
});
