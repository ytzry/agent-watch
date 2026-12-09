import { html } from '../lib/preact-lib.js';

/**
 * 轻量下拉：原生 <select> + shadcn 风格外观。
 * 比原 aw-select 的自定义面板简单得多，触屏/键鼠/读屏都直接可用。
 */
export function Select({ value, options = [], onChange, name = '' }) {
  return html`
    <span class="aw-select">
      <select name=${name} value=${value} onChange=${(e) => onChange?.(e.target.value)}>
        ${options.map((o) => html`
          <option value=${o.value} selected=${o.value === value}>${o.label}</option>
        `)}
      </select>
      <svg class="chevron" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  `;
}
