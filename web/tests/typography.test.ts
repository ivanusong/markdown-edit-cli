import { expect, test } from 'bun:test';
import { resolveTypography } from '../src/typography.ts';

test('only changed fields override configured typography', () => {
  const config = { font_size: 20, line_height: 1.8, text_align: 'justify' as const };
  expect(resolveTypography(config, { font_size: 18, text_align: 'left' }, false)).toEqual({
    font_size: 18, line_height: 1.8, content_width: 760, text_align: 'left',
  });
  expect(resolveTypography(config, {}, false)).toEqual({ ...config, content_width: 760 });
});

test('touch typography keeps an editable default and a 16px minimum', () => {
  expect(resolveTypography({}, {}, true).font_size).toBe(17);
  expect(resolveTypography({}, { font_size: 13 }, true).font_size).toBe(16);
  expect(resolveTypography({ font_size: 21 }, {}, true).font_size).toBe(21);
});
