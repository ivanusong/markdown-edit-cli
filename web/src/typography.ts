import type { FileConfig } from './api.ts';
import { isTouchDevice } from './editor-preferences.ts';
import { text } from './i18n.ts';
import { readTypography, resetTypography, saveTypography, type Typography } from './preferences.ts';

export function resolveTypography(config: FileConfig, prefs: Typography, touch: boolean, defaults: Required<Typography>) {
  return {
    font_size: Math.max(touch ? 16 : 1, prefs.font_size ?? (config.font_size || (touch ? 17 : defaults.font_size))),
    line_height: prefs.line_height ?? (config.line_height && config.line_height > 0 ? config.line_height : defaults.line_height),
    content_width: prefs.content_width ?? (config.content_width || defaults.content_width),
    text_align: prefs.text_align ?? config.text_align ?? defaults.text_align,
  };
}

export function mountTypography(panel: HTMLElement, config: FileConfig = {}) {
  const touch = isTouchDevice();
  // Snapshot before applying preferences so reset never reads our own inline overrides.
  const css = getComputedStyle(document.documentElement);
  const defaults: Required<Typography> = {
    font_size: parseFloat(css.getPropertyValue('--wedit-font-size')),
    line_height: parseFloat(css.getPropertyValue('--wedit-line-height')),
    content_width: parseFloat(css.getPropertyValue('--editor-max-width')),
    text_align: css.getPropertyValue('--wedit-text-align').trim() === 'justify' ? 'justify' : 'left',
  };
  const controls = [
    ['font_size', text.fontSize, touch ? 16 : 12, 36, 1],
    ['line_height', text.lineHeight, 1, 3, 0.05],
    ['content_width', text.contentWidth, 400, 1600, 40],
  ] as const;
  let prefs = readTypography();
  let values = resolveTypography(config, prefs, touch, defaults);
  panel.innerHTML = controls.map(([key, label]) => `
    <div class="wedit-setting">
      <span>${label}</span>
      <div class="wedit-stepper" data-key="${key}">
        <button type="button" aria-label="${label} −">−</button>
        <output aria-label="${label}"></output>
        <button type="button" aria-label="${label} +">+</button>
      </div>
    </div>`).join('') + `
    <div class="wedit-setting">
      <span>${text.alignment}</span>
      <div class="wedit-segments">
        <button type="button" data-align="left">${text.alignLeft}</button>
        <button type="button" data-align="justify">${text.justify}</button>
      </div>
    </div>
    <button type="button" class="wedit-reset">${text.resetTypography}</button>`;

  const renderers = controls.map(([key, , min, max, step]) => {
    const row = panel.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
    const [minus, plus] = row.querySelectorAll('button');
    const output = row.querySelector('output')!;
    const adjust = (delta: number) => {
      const next = Number((values[key] + delta).toFixed(2));
      values[key] = delta > 0 ? Math.min(max, next) : Math.max(min, next);
      prefs[key] = values[key];
      saveTypography({ [key]: values[key] });
      render();
    };
    minus.onclick = () => adjust(-step);
    plus.onclick = () => adjust(step);
    return () => {
      minus.disabled = values[key] <= min;
      plus.disabled = values[key] >= max;
      output.value = key === 'line_height' ? String(values[key]) : values[key] + ' px';
    };
  });
  const align = panel.querySelectorAll<HTMLButtonElement>('[data-align]');
  for (const button of align) {
    button.onclick = () => {
      values.text_align = button.dataset.align === 'justify' ? 'justify' : 'left';
      prefs.text_align = values.text_align;
      saveTypography({ text_align: values.text_align });
      render();
    };
  }
  panel.querySelector<HTMLButtonElement>('.wedit-reset')!.onclick = () => {
    resetTypography();
    prefs = {};
    values = resolveTypography(config, prefs, touch, defaults);
    render();
  };

  function render() {
    const style = document.documentElement.style;
    style.setProperty('--wedit-font-size', touch || prefs.font_size || config.font_size ? values.font_size + 'px' : null);
    style.setProperty('--wedit-line-height', prefs.line_height || config.line_height ? String(values.line_height) : null);
    style.setProperty('--editor-max-width', prefs.content_width || config.content_width ? values.content_width + 'px' : null);
    style.setProperty('--wedit-text-align', prefs.text_align ?? config.text_align ?? null);
    for (const update of renderers) update();
    for (const button of align) button.setAttribute('aria-pressed', String(button.dataset.align === values.text_align));
  }
  render();
}
