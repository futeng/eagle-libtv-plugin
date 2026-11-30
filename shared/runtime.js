// Eagle exposes CommonJS built-ins in the renderer. Node tests use the same modules.
export const native = typeof require === 'function'
  ? require
  : (await import('node:module')).createRequire(import.meta.url);
export const fs = native('fs').promises;
export const path = native('path');
