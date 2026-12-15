import { QueryClient } from '@tanstack/react-query';

/**
 * Кэш запросов одной учётки. При смене учётки AuthProvider берёт новый экземпляр: запоздавший обработчик прежней
 * учётки (onError/onSuccess мутации, ответ в полёте) пишет в её экземпляр, который уже никто не читает.
 */
export const createAppQueryClient = (): QueryClient => {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: false,
        refetchOnMount: false,
        retry: 1,
      },
    },
  });

  if (import.meta.env.DEV && typeof window !== 'undefined') {
    // DEV-only хук для отладки кеша React Query из консоли:
    // window.__qc__.removeQueries({ queryKey: ['structure', 'tree'] }) — симулировать cold cache miss.
    (window as Window & { __qc__?: QueryClient }).__qc__ = client;
  }

  return client;
};
