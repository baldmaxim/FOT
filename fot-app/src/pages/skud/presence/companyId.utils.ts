/** Synced-компании имеют local UUID. Unsynced = `sigur::ID`, fallback = `__no_company__`. */
export const isSyncedCompanyId = (id: string): boolean =>
  !id.startsWith('sigur::') && id !== '__no_company__';

/** Группа «Организации заказчиков» (миграция 397) — тот же id, что CUSTOMER_GROUP_ID на сервере. */
export const CUSTOMER_GROUP_ID = 'customers';

export const isCustomerGroupId = (id: string): boolean => id === CUSTOMER_GROUP_ID;
