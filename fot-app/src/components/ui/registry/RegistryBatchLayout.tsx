import type { FC, ReactNode } from 'react';

import styles from './RegistryBatchLayout.module.css';

interface IRegistryBatchLayoutProps {
  /** «Сотрудники»: подпись, подсказка и поиск по ФИО. */
  search: ReactNode;
  /** Общие поля окна (сумма всем, вид, месяц, период, комментарий, файлы). */
  fields: ReactNode;
  /** Выбранные — BatchEmployeeAmounts. */
  picked: ReactNode;
}

/**
 * Раскладка окна «на нескольких» (RegistryFormModal wide): окно от 800px — слева поиск и поля (своя прокрутка), справа
 * выбранные во всю высоту окна; уже — одна колонка: поиск, выбранные, поля (прокручивается тело окна). Ширину меряет
 * само окно (container query), а не экран: внутри окна «Справочника» оно уже.
 */
export const RegistryBatchLayout: FC<IRegistryBatchLayoutProps> = ({ search, fields, picked }) => (
  <div className={styles.layout}>
    <div className={styles.left}>
      <div className={styles.search}>{search}</div>
      <div className={styles.fields}>{fields}</div>
    </div>
    <div className={styles.picked}>{picked}</div>
  </div>
);
