// Подписи статусов дня в режиме «Уволенные» (сетка и окно истории отправок в 1С).

export const DISMISSAL_DAY_STATUS_LABEL: Record<string, string> = {
  work: 'Работа',
  manual: 'Часы вручную',
  absent: 'Неявка',
  sick: 'Больничный',
  sick_worked: 'Работал на больничном',
  vacation: 'Отпуск',
  remote: 'Удалёнка',
  unpaid: 'Без сохранения',
  educational_leave: 'Учебный отпуск',
  study_day: 'Учебный день',
};

export const dismissalDayStatusLabel = (status: string): string => DISMISSAL_DAY_STATUS_LABEL[status] ?? status;
