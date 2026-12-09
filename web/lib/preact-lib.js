/**
 * Preact + htm 统一入口（零构建，本地 vendor）
 * 组件统一从这里 import，避免每个文件各写一遍 htm.bind(h)。
 */
import { h, render, Fragment } from './preact.mjs';
import htm from './htm.mjs';
import {
  useState, useEffect, useMemo, useRef, useCallback, useReducer,
} from './preact-hooks.mjs';

const html = htm.bind(h);

export {
  h, render, Fragment, html,
  useState, useEffect, useMemo, useRef, useCallback, useReducer,
};
