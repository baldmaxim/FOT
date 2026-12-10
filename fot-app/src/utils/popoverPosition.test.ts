import { describe, expect, it } from 'vitest';

import { clampPopoverLeft } from './popoverPosition';

// Рабочая область справа от развёрнутого меню (240 px) на экране 1280.
const MAIN = { left: 240, right: 1280 };

describe('окно фильтра — в рабочей области, не под боковым меню', () => {
  it('желаемое положение внутри области — без изменений', () => {
    expect(clampPopoverLeft(500, 320, MAIN)).toBe(500);
  });

  it('у первого столбца (левее области) — к левому краю области с отступом', () => {
    expect(clampPopoverLeft(362 - 160, 320, MAIN)).toBe(248);
    expect(clampPopoverLeft(-40, 320, MAIN)).toBe(248);
  });

  it('у последнего столбца (правее области) — к правому краю с отступом', () => {
    expect(clampPopoverLeft(1100, 320, MAIN)).toBe(1280 - 320 - 8);
  });

  it('без меню (область — весь экран) — прежнее поведение', () => {
    expect(clampPopoverLeft(-40, 320, { left: 0, right: 1280 })).toBe(8);
  });

  it('область уже окна — к её левому краю (левый край окна виден)', () => {
    expect(clampPopoverLeft(400, 320, { left: 240, right: 500 })).toBe(248);
  });
});
