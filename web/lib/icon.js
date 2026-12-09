import { html } from './preact-lib.js';
import { icon } from './icons.js';

/** 直接渲染 lucide SVG（避免 VDOM 被 createIcons 替换后 diff 混乱） */
export function Icon({ name }) {
  return html`
    <span class="aw-ic-host" style="display:inline-flex;align-items:center;vertical-align:middle"
      dangerouslySetInnerHTML=${{ __html: icon(name) }}></span>
  `;
}
