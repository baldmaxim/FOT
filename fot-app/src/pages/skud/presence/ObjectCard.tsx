import type { FC } from 'react';
import { MapPinIcon, BuildingIcon } from '../../../components/ui/Icons';
import type { IPresenceObjectBucket, IPresenceObjectCompany } from '../../../types';
import { isCustomerGroupId } from './companyId.utils';
import styles from './SkudPresencePage.module.css';

const TOP_COMPANIES_LIMIT = 5;

const pluralCompanies = (n: number): string => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'компания';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'компании';
  return 'компаний';
};

const CompanyRow: FC<{ company: IPresenceObjectCompany }> = ({ company }) => (
  <div className={styles.companyStatic}>
    <span className={styles.companyName}>
      <BuildingIcon className={styles.companyIcon} />
      {company.company_name}
    </span>
    <span className={styles.companyCount}>
      {company.online_count}
      <span className={styles.companyCountLabel}>чел.</span>
    </span>
  </div>
);

interface IObjectCardProps {
  bucket: IPresenceObjectBucket;
  onOpenDetails: (bucket: IPresenceObjectBucket) => void;
}

/**
 * Карточка объекта: первые компании по численности, «Организации заказчиков» — всегда видна и последней
 * среди строк компаний (не уходит в «Прочие»), «Прочие — …» — под ними.
 */
export const ObjectCard: FC<IObjectCardProps> = ({ bucket, onOpenDetails }) => {
  const customers = bucket.companies.find(company => isCustomerGroupId(company.company_id)) ?? null;
  const regular = bucket.companies.filter(company => !isCustomerGroupId(company.company_id));
  const visibleCompanies = regular.slice(0, TOP_COMPANIES_LIMIT);
  const restCompanies = regular.slice(TOP_COMPANIES_LIMIT);
  const restEmployees = restCompanies.reduce((sum, c) => sum + c.online_count, 0);

  return (
    <article
      className={`${styles.card} ${styles.cardClickable}`}
      onClick={() => onOpenDetails(bucket)}
      role="button"
      tabIndex={0}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenDetails(bucket);
        }
      }}
    >
      <div className={styles.cardHeader}>
        <div className={styles.cardTitle}>
          <MapPinIcon className={styles.cardIcon} />
          <span>{bucket.object_name}</span>
        </div>
        <div className={styles.cardCount}>
          <span className={styles.cardCountValue}>{bucket.online_count}</span>
          <span className={styles.cardCountLabel}>{bucket.is_partial ? 'ваши' : 'в моменте'}</span>
        </div>
      </div>
      {bucket.companies.length === 0 ? (
        <div className={styles.cardEmpty}>Сейчас никого нет</div>
      ) : (
        <div className={styles.cardBody}>
          {visibleCompanies.map(company => (
            <CompanyRow key={company.company_id} company={company} />
          ))}
          {customers && <CompanyRow company={customers} />}
          {restCompanies.length > 0 && (
            <div className={styles.companyStaticMore}>
              Прочие — {restCompanies.length} {pluralCompanies(restCompanies.length)}, {restEmployees} чел.
            </div>
          )}
        </div>
      )}
    </article>
  );
};
