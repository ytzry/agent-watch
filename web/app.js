import { html, render } from './lib/preact-lib.js';
import { Home } from './pages/home.js';
import { Settings } from './pages/settings.js';

// 整个应用挂在一个 shadow root 里：页面/卡片 CSS 互相隔离，也不会污染主题
const host = document.getElementById('app');
const root = host.attachShadow({ mode: 'open' });

const base = document.createElement('style');
base.textContent = `
  :host { display: block; height: 100%; }
  .app-root { height: 100%; }
`;
const container = document.createElement('div');
container.className = 'app-root';
root.append(base, container);

function currentPath() {
  const hash = location.hash || '#/';
  return hash.replace(/^#/, '') || '/';
}

function route() {
  // 兼容旧 ofa 路由的书签（#/pages/settings.html）
  const path = currentPath();
  const Page = path.startsWith('/settings') || path.includes('settings.html') ? Settings : Home;
  render(html`<${Page} />`, container);
}

window.addEventListener('hashchange', route);
route();
