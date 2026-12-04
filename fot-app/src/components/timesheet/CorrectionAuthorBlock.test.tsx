import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ICorrectionSourceRequest } from '../../services/correctionAttachmentsService';
import { CorrectionAuthorBlock } from './CorrectionAuthorBlock';
import { CorrectionAuthorLine } from './CorrectionAuthorLine';
import { CorrectionSourceRequestLine } from './CorrectionSourceRequestLine';

const correctedAt = '2026-12-01T10:28:00Z';
const source = {
  id: 42, author_name: 'Тестов Алексей', submitted_at: '2026-11-27T07:00:00Z',
  reviewer_name: 'Тестова Анна Игоревна', reviewed_at: correctedAt,
};

function render(request: ICorrectionSourceRequest | null) {
  const client = new QueryClient();
  client.setQueryData(['correction-source-request', 7, correctedAt], request);
  const props = { adjustmentId: 7, authorName: 'Автор правки', correctedAt, formatDate: (date: string) => date.slice(0, 10) };
  return renderToStaticMarkup(<QueryClientProvider client={client}>
    <CorrectionAuthorBlock {...props} /><CorrectionAuthorLine {...props} />
    <CorrectionSourceRequestLine adjustmentId={7} updatedAt={correctedAt} formatDate={props.formatDate} />
  </QueryClientProvider>);
}

describe('автор и согласующий в карточке дня и объекта', () => {
  it('раздельно подписывает заявление и его согласование', () => {
    const html = render(source);
    expect(html).toContain('Тестов Алексей');
    expect(html).toContain('Подал заявление · 2026-11-27');
    expect(html).toContain('✎ Подано · Тестов А. · 2026-11-27');
    expect(html).toContain('✓ Согласовано');
    expect(html).toContain('Тестова А. И. · 2026-12-01');
  });
  it('подписывает редактора и дату ручной корректировки', () => {
    const html = render(null);
    expect(html).toContain('Внёс корректировку · 2026-12-01');
    expect(html).toContain('✎ Внёс · Автор П. · 2026-12-01');
    expect(html).not.toContain('✓ Согласовано');
  });
});
