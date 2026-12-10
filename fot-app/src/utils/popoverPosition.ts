/**
 * Левый край окна-фильтра (или меню «Столбцы») у кнопки в заголовке таблицы. Прижимается к рабочей области, а не к
 * экрану: слева экрана — фиксированное боковое меню (z-index выше окна), и окно у первого столбца уходило под него.
 */
export interface IPopoverBounds {
  left: number;
  right: number;
}

/** Желаемый левый край — внутри области с отступом gap; область уже окна — к её левому краю. */
export const clampPopoverLeft = (desired: number, width: number, bounds: IPopoverBounds, gap = 8): number =>
  Math.max(bounds.left + gap, Math.min(desired, bounds.right - width - gap));

/**
 * Рабочая область справа от бокового меню — `<main>` лейаута (его margin-left = ширина меню, и свёрнутого). Таблица в
 * окне, отданном в body (нет `<main>` выше), — весь экран, как раньше.
 */
export const popoverBounds = (anchor: HTMLElement): IPopoverBounds => {
  const main = anchor.closest('main');
  if (!main) return { left: 0, right: window.innerWidth };
  const rect = main.getBoundingClientRect();
  return { left: Math.max(0, rect.left), right: Math.min(window.innerWidth, rect.right) };
};
