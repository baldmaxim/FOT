import type { FC } from 'react';
import {
  CONTRACT_TYPE_OPTIONS,
  EXTRA_MOBILE_LABEL,
  EXTRA_TRAVEL_LABEL,
  EXTRA_WORKWEAR_LABEL,
  PAYMENT_DATES_TEXT,
  PROBATION_OPTIONS,
  SCHEDULE_TYPE_OPTIONS,
  WORK_PLACE_OPTIONS,
  type IOnboardingForm,
  type OnboardingDraftField,
  type OnboardingDraftPatch,
} from '../../../services/hiringOnboardingService';
import { toMoscowDateIso } from '../../../utils/moscowDate';
import { formatDateRu, maskSalaryInput, salaryInputValue, startDateBounds, type SalaryField } from './onboardingFormat';
import { CheckField, ChoiceGroup, FormItem, MoneyField, ReadValue, TextField } from './OnboardingFieldParts';
import ui from './onboarding.module.css';
import styles from './OnboardingFormFields.module.css';

interface IOnboardingFormFieldsProps {
  form: IOnboardingForm;
  draft: OnboardingDraftPatch;
  /** Правит только руководитель бланка, пока бланк у него (caps.can_edit). */
  editable: boolean;
  /** Номера незаполненных пунктов после попытки отправить. */
  missing: ReadonlySet<number>;
  onChange: (patch: OnboardingDraftPatch) => void;
}

const submittedDate = (iso: string | null): string | null => {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : formatDateRu(toMoscowDateIso(date));
};

/** 14 пунктов бланка заявки на приём на работу (приложение 1 к приказу №2). */
export const OnboardingFormFields: FC<IOnboardingFormFieldsProps> = ({ form, draft, editable, missing, onChange }) => {
  const value = <K extends OnboardingDraftField>(field: K): OnboardingDraftPatch[K] => (
    draft[field] !== undefined ? draft[field] : (form[field] as OnboardingDraftPatch[K])
  );
  const set = <K extends OnboardingDraftField>(field: K) => (next: OnboardingDraftPatch[K]) => (
    onChange({ [field]: next } as OnboardingDraftPatch)
  );
  const setSalary = (field: SalaryField) => (text: string) => (
    onChange({ [field]: maskSalaryInput(text, salaryInputValue(form, draft, field)) } as OnboardingDraftPatch)
  );
  const bounds = startDateBounds();
  const hidden = form.salary_hidden;
  const extras = [
    value('extra_travel') ? EXTRA_TRAVEL_LABEL : null,
    value('extra_mobile') ? EXTRA_MOBILE_LABEL : null,
    value('extra_workwear') ? EXTRA_WORKWEAR_LABEL : null,
    value('extra_other') ? `Иное: ${value('extra_other')}` : null,
  ].filter((item): item is string => item != null);
  const timeFrom = value('work_time_from');
  const timeTo = value('work_time_to');
  const lunch = value('lunch_text');

  return (
    <div className={styles.items}>
      <FormItem n={1} title="Дата заполнения">
        <ReadValue value={submittedDate(form.submitted_at)} />
        {!form.submitted_at && <span className={ui.hint}>Ставится при отправке на согласование</span>}
      </FormItem>

      <FormItem n={2} title="Характер договора" missing={missing.has(2)}>
        <ChoiceGroup name="contract_type" options={CONTRACT_TYPE_OPTIONS} value={value('contract_type')} onChange={set('contract_type')} editable={editable} />
      </FormItem>

      <FormItem n={3} title="Подразделение" missing={missing.has(3)}>
        <TextField value={value('department_name')} onChange={set('department_name')} editable={editable} clearLabel="Очистить подразделение" maxLength={300} />
      </FormItem>

      <FormItem n={4} title="ФИО работника" missing={missing.has(4)}>
        <TextField value={value('employee_full_name')} onChange={set('employee_full_name')} editable={editable} clearLabel="Очистить ФИО работника" maxLength={300} />
      </FormItem>

      <FormItem n={5} title="Должность" missing={missing.has(5)}>
        <TextField value={value('position_title')} onChange={set('position_title')} editable={editable} clearLabel="Очистить должность" maxLength={300} />
      </FormItem>

      <FormItem n={6} title="Подчинение" note="(руководитель отдела / подразделения)" missing={missing.has(6)}>
        <TextField value={value('reports_to')} onChange={set('reports_to')} editable={editable} clearLabel="Очистить подчинение" maxLength={300} />
      </FormItem>

      <FormItem n={7} title="Дата выхода на работу">
        {editable ? (
          <input
            type="date"
            className={ui.nativeInput}
            value={value('start_date') ?? ''}
            min={bounds.min}
            max={bounds.max}
            onChange={event => onChange({ start_date: event.target.value })}
            aria-label="Дата выхода на работу"
          />
        ) : <ReadValue value={formatDateRu(form.start_date)} />}
      </FormItem>

      <FormItem n={8} title="График работы" missing={missing.has(8)}>
        <ChoiceGroup name="schedule_type" options={SCHEDULE_TYPE_OPTIONS} value={value('schedule_type')} onChange={set('schedule_type')} editable={editable} layout="column" />
        {editable ? (
          <div className={styles.timeRow}>
            <label className={ui.field}>
              <span className={ui.label}>Рабочий день с</span>
              <input type="time" className={ui.nativeInput} value={timeFrom ?? ''} onChange={event => onChange({ work_time_from: event.target.value || null })} />
            </label>
            <label className={ui.field}>
              <span className={ui.label}>по</span>
              <input type="time" className={ui.nativeInput} value={timeTo ?? ''} onChange={event => onChange({ work_time_to: event.target.value || null })} />
            </label>
            <div className={styles.timeLunch}>
              <TextField label="Обед" value={lunch} onChange={set('lunch_text')} editable clearLabel="Очистить обед" placeholder="13:00–14:00" maxLength={200} />
            </div>
          </div>
        ) : (
          <ReadValue value={timeFrom || timeTo || lunch
            ? `Рабочий день: с ${timeFrom ?? '—'} по ${timeTo ?? '—'}${lunch ? `, обед ${lunch}` : ''}`
            : null}
          />
        )}
      </FormItem>

      <FormItem n={9} title="Место работы" missing={missing.has(9)}>
        <ChoiceGroup name="work_place_type" options={WORK_PLACE_OPTIONS} value={value('work_place_type')} onChange={set('work_place_type')} editable={editable} />
        <TextField value={value('work_place_text')} onChange={set('work_place_text')} editable={editable} clearLabel="Очистить место работы" placeholder="Адрес или название объекта" maxLength={300} />
      </FormItem>

      <FormItem n={10} title="Испытательный срок" missing={missing.has(10)}>
        <ChoiceGroup name="probation_type" options={PROBATION_OPTIONS} value={value('probation_type')} onChange={set('probation_type')} editable={editable} />
        {value('probation_type') === 'other' && (
          <TextField value={value('probation_text')} onChange={set('probation_text')} editable={editable} clearLabel="Очистить испытательный срок" placeholder="Например: 1 месяц" maxLength={200} />
        )}
      </FormItem>

      <FormItem n={11} title="Заработная плата на руки" missing={missing.has(11)}>
        <div className={styles.moneyRow}>
          <MoneyField label="Испытательный период" inputValue={salaryInputValue(form, draft, 'salary_probation')} savedValue={form.salary_probation} onChange={setSalary('salary_probation')} editable={editable} hidden={hidden} />
          <MoneyField label="Основной период" inputValue={salaryInputValue(form, draft, 'salary_main')} savedValue={form.salary_main} onChange={setSalary('salary_main')} editable={editable} hidden={hidden} />
        </div>
      </FormItem>

      <FormItem n={12} title="Разбивка заработной платы на основную и премиальную часть">
        <div className={styles.moneyRow}>
          <MoneyField label="Основная" inputValue={salaryInputValue(form, draft, 'salary_base_part')} savedValue={form.salary_base_part} onChange={setSalary('salary_base_part')} editable={editable} hidden={hidden} />
          <MoneyField label="Премиальная" inputValue={salaryInputValue(form, draft, 'salary_bonus_part')} savedValue={form.salary_bonus_part} onChange={setSalary('salary_bonus_part')} editable={editable} hidden={hidden} />
        </div>
      </FormItem>

      <FormItem n={13} title="Дата выплаты заработной платы">
        <ReadValue value={PAYMENT_DATES_TEXT} />
      </FormItem>

      <FormItem n={14} title="Дополнительные условия" note="(если имеются)">
        {editable ? (
          <div className={styles.checks}>
            <CheckField label={EXTRA_TRAVEL_LABEL} checked={value('extra_travel') === true} onChange={set('extra_travel')} />
            <CheckField label={EXTRA_MOBILE_LABEL} checked={value('extra_mobile') === true} onChange={set('extra_mobile')} />
            <CheckField label={EXTRA_WORKWEAR_LABEL} checked={value('extra_workwear') === true} onChange={set('extra_workwear')} />
            <TextField label="Иное" value={value('extra_other')} onChange={set('extra_other')} editable clearLabel="Очистить иное условие" maxLength={500} />
          </div>
        ) : extras.length > 0 ? (
          <ul className={styles.readList}>{extras.map(item => <li key={item}>{item}</li>)}</ul>
        ) : <ReadValue value={null} />}
      </FormItem>
    </div>
  );
};
