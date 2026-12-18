import { expect, test } from 'bun:test';
import { resolveTypography } from '../src/typography.ts';

const defaults = { font_size: 15, line_height: 1.7, content_width: 800, text_align: 'justify' } as const;

test('the panel follows stylesheet defaults without config or preferences', () => {
  expect(resolveTypography({}, {}, false, defaults)).toEqual(defaults);
});

test('only changed fields override configured typography', () => {
  const config = { font_size: 20, line_height: 1.8, text_align: 'justify' as const };
  expect(resolveTypography(config, { font_size: 18, text_align: 'left' }, false, defaults)).toEqual({
    font_size: 18, line_height: 1.8, content_width: 800, text_align: 'left',
  });
  expect(resolveTypography(config, {}, false, defaults)).toEqual({ ...config, content_width: 800 });
});

test('touch typography keeps an editable default and a 16px minimum', () => {
  expect(resolveTypography({}, {}, true, defaults).font_size).toBe(17);
  expect(resolveTypography({}, { font_size: 13 }, true, defaults).font_size).toBe(16);
  expect(resolveTypography({ font_size: 21 }, {}, true, defaults).font_size).toBe(21);
});
