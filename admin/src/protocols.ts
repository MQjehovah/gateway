export const PROTOCOLS = ['OPENAI_CHAT', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const;
export type Protocol = typeof PROTOCOLS[number];

export const DEFAULT_PROTOCOL_PATHS: Record<Protocol, string> = {
  OPENAI_CHAT: '/chat/completions',
  OPENAI_RESPONSES: '/responses',
  ANTHROPIC_MESSAGES: '/v1/messages'
};

export function effectiveProtocolPath(protocol: string, path: string | null | undefined): string {
  return path || DEFAULT_PROTOCOL_PATHS[protocol as Protocol] || '';
}

/** 新 provider 的默认转发路径：MOSS 只做音频转写，其余默认 chat completions。 */
export function defaultProviderPath(type: string): string {
  return type === 'MOSS' ? '/v1/audio/transcriptions' : DEFAULT_PROTOCOL_PATHS.OPENAI_CHAT;
}

/** 非 chat 类 provider（当前只有 MOSS）创建时不写 OPENAI_CHAT protocol。 */
export function createsOpenAiChatProtocol(type: string): boolean {
  return type !== 'MOSS';
}
